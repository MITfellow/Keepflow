/**
 * Runtime validation for agent-authored S-UI payloads.
 *
 * Mirrors packages/arp-spec/schemas/agent-ui.schema.json (the closed
 * 17-component catalogue, S-082) with zod, line-for-line against the
 * generated schemas in
 * packages/arp-spec/src/generated-ts/agent-ui.ts. One deliberate
 * tightening: CitationList `url` must be a credential-free https URL
 * (the schema description says "plain https link"; the generated
 * z.url() would also accept javascript:/credentialed URLs, which
 * docs/sdk/06-security-model.md §13 forbids rendering).
 *
 * Unknown component types, unknown top-level/component fields, and
 * invalid shapes are rejected. Callers must render nothing for a
 * rejected payload (never partially) — AgentUiRenderer does this.
 */
import { z } from "zod";
import type { AgentUi, Component, RenderOp } from "./types";
import { isSafeSameOriginPath } from "./utils";

const idField = z.string().min(1).max(128).optional();

/** L-2 resource bounds: validation must reject hostile oversize payloads
 *  cheaply instead of iterating unbounded agent-supplied structures. */
const MAX_COMPONENTS = 200;
const MAX_ITEMS = 200;
const MAX_ROWS = 500;
const MAX_CELLS = 50;
const MAX_COLUMNS = 50;
const MAX_CHART_KEYS = 64;
const MAX_PATCH_KEYS = 20;

function httpsUrlNoCredentials(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

const httpsUrl = z
  .string()
  .refine(httpsUrlNoCredentials, { message: "Citation url must be a credential-free https URL." });

/** L-2: citation href (host/agent carried) must pass the same gate the
 *  renderer applies — credential-free https or a safe same-origin path. */
const safeHref = z.string().refine(
  (v) => httpsUrlNoCredentials(v) || isSafeSameOriginPath(v),
  { message: "Citation href must be a credential-free https URL or a same-origin path." },
);

export const ComponentMarkdownSchema = z.strictObject({
  id: idField,
  type: z.literal("Markdown"),
  text: z.string(),
});

export const ComponentCodeBlockSchema = z.strictObject({
  id: idField,
  type: z.literal("CodeBlock"),
  code: z.string(),
  language: z.string().optional(),
});

export const ComponentCodeDiffSchema = z.strictObject({
  id: idField,
  type: z.literal("CodeDiff"),
  diff: z.string(),
  language: z.string().optional(),
});

export const ComponentCalloutSchema = z.strictObject({
  id: idField,
  type: z.literal("Callout"),
  text: z.string(),
  tone: z.enum(["info", "success", "warning", "error"]).optional(),
});

export const ComponentCitationListSchema = z.strictObject({
  id: idField,
  type: z.literal("CitationList"),
  items: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(1000),
        url: httpsUrl.optional(),
        href: safeHref.optional(),
        ref: z.string().min(1).max(512).optional(),
        kind: z.string().min(1).max(64).optional(),
      }),
    )
    .min(1)
    .max(MAX_ITEMS),
});

export const ComponentMetricCardSchema = z.strictObject({
  id: idField,
  type: z.literal("MetricCard"),
  label: z.string().min(1),
  value: z.union([z.string(), z.number()]),
  unit: z.string().optional(),
});

const cellSchema = z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]);

export const ComponentDataTableSchema = z.strictObject({
  id: idField,
  type: z.literal("DataTable"),
  columns: z.array(z.string().max(200)).min(1).max(MAX_COLUMNS),
  rows: z.array(z.array(cellSchema).max(MAX_CELLS)).max(MAX_ROWS),
});

export const ComponentChartSchema = z.strictObject({
  id: idField,
  type: z.literal("Chart"),
  chart_type: z.enum(["bar", "line", "pie"]),
  data: z
    .record(z.string(), z.unknown())
    .refine((d) => Object.keys(d).length <= MAX_CHART_KEYS, {
      message: `Chart data must have at most ${MAX_CHART_KEYS} keys.`,
    }),
  title: z.string().max(1000).optional(),
});

export const ComponentKeyValueListSchema = z.strictObject({
  id: idField,
  type: z.literal("KeyValueList"),
  items: z
    .array(
      z.strictObject({
        key: z.string().min(1).max(1000),
        value: cellSchema,
      }),
    )
    .min(1)
    .max(MAX_ITEMS),
});

export const ComponentStatusBadgeSchema = z.strictObject({
  id: idField,
  type: z.literal("StatusBadge"),
  label: z.string().min(1),
  tone: z.enum(["info", "success", "warning", "error", "neutral"]).optional(),
});

export const ComponentStepTimelineSchema = z.strictObject({
  id: idField,
  type: z.literal("StepTimeline"),
  steps: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(1000),
        status: z.enum(["pending", "running", "completed", "failed", "cancelled"]),
        detail: z.string().max(5000).optional(),
      }),
    )
    .min(1)
    .max(MAX_ITEMS),
});

export const ComponentProgressBarSchema = z.strictObject({
  id: idField,
  type: z.literal("ProgressBar"),
  value: z.number().min(0).max(100),
  label: z.string().optional(),
});

export const ComponentArtifactPreviewSchema = z.strictObject({
  id: idField,
  type: z.literal("ArtifactPreview"),
  artifact_id: z.string().min(1),
  media_type: z.string().optional(),
  name: z.string().optional(),
});

export const ComponentCostSummarySchema = z.strictObject({
  id: idField,
  type: z.literal("CostSummary"),
  amount_minor: z.number().int().min(0).max(9007199254740991),
  currency: z.string().regex(/^[A-Z]{3}$/),
  label: z.string().optional(),
});

export const ComponentActionRowSchema = z.strictObject({
  id: idField,
  type: z.literal("ActionRow"),
  actions: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(128),
        label: z.string().min(1).max(200),
        style: z.enum(["primary", "secondary", "danger"]).optional(),
      }),
    )
    .min(1)
    .max(20),
});

export const ComponentApprovalCardSchema = z.strictObject({
  id: idField,
  type: z.literal("ApprovalCard"),
  approval_id: z.string().min(1).max(256),
  prompt: z.string().min(1).max(2000),
  scopes: z.array(z.string().min(1).max(128)).max(50).optional(),
});

export const ComponentInlineFormSchema = z.strictObject({
  id: idField,
  type: z.literal("InlineForm"),
  form_id: z.string().min(1).max(256),
  fields: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(128),
        label: z.string().min(1).max(200),
        type: z.enum(["text", "number", "boolean", "textarea"]),
        required: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(50),
});

/** Closed union of the 17 catalogue components (S-082). */
export const AgentUiComponentSchema = z.union([
  ComponentMarkdownSchema,
  ComponentCodeBlockSchema,
  ComponentCodeDiffSchema,
  ComponentCalloutSchema,
  ComponentCitationListSchema,
  ComponentMetricCardSchema,
  ComponentDataTableSchema,
  ComponentChartSchema,
  ComponentKeyValueListSchema,
  ComponentStatusBadgeSchema,
  ComponentStepTimelineSchema,
  ComponentProgressBarSchema,
  ComponentArtifactPreviewSchema,
  ComponentCostSummarySchema,
  ComponentActionRowSchema,
  ComponentApprovalCardSchema,
  ComponentInlineFormSchema,
]);

export const AgentUiPayloadSchema = z.strictObject({
  ui_schema_version: z.number().int().min(1),
  components: z.array(AgentUiComponentSchema).min(1).max(MAX_COMPONENTS),
});

/** Incremental render ops (S-083): replace | append | update. */
export const RenderOpReplaceSchema = z.strictObject({
  op: z.literal("replace"),
  component: AgentUiComponentSchema,
});

export const RenderOpAppendSchema = z.strictObject({
  op: z.literal("append"),
  component: AgentUiComponentSchema,
});

export const RenderOpUpdateSchema = z.strictObject({
  op: z.literal("update"),
  id: z.string().min(1),
  patch: z
    .record(z.string(), z.unknown())
    .refine((p) => Object.keys(p).length <= MAX_PATCH_KEYS, {
      message: `Update patch must have at most ${MAX_PATCH_KEYS} keys.`,
    }),
});

export const RenderOpSchema = z.union([
  RenderOpReplaceSchema,
  RenderOpAppendSchema,
  RenderOpUpdateSchema,
]);

export type ValidateAgentUiResult =
  | { ok: true; value: AgentUi }
  | { ok: false; errors: string[] };

function errorMessages(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

/**
 * Validate an unknown value as a UiPayload ({ui_schema_version,
 * components}). Accepts either the payload object or a bare component
 * array (wrapped as ui_schema_version 1) for host convenience.
 * Rejects unknown types/fields/invalid shapes; never coerces.
 */
export function validateAgentUi(input: unknown): ValidateAgentUiResult {
  const candidate: unknown = Array.isArray(input)
    ? { ui_schema_version: 1, components: input }
    : input;
  const parsed = AgentUiPayloadSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, errors: errorMessages(parsed.error) };
  }
  return { ok: true, value: parsed.data as AgentUi };
}

/** Validate a single unknown value as one catalogue component. */
export function validateAgentUiComponent(
  input: unknown,
): { ok: true; value: Component } | { ok: false; errors: string[] } {
  const parsed = AgentUiComponentSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, errors: errorMessages(parsed.error) };
  }
  return { ok: true, value: parsed.data as Component };
}

/** Validate a single unknown value as a render op. */
export function validateRenderOp(
  input: unknown,
): { ok: true; value: RenderOp } | { ok: false; errors: string[] } {
  const parsed = RenderOpSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, errors: errorMessages(parsed.error) };
  }
  return { ok: true, value: parsed.data as RenderOp };
}

/**
 * Apply one validated render op to a component list (S-083/S-086).
 * - replace: the whole tree becomes [component].
 * - append: component is appended.
 * - update: shallow-merge `patch` into the component with `id`
 *   (type/id are identity and cannot be patched); the merged result
 *   is re-validated and the op is dropped (list unchanged) if it
 *   would become invalid — tolerant per R-19, never throws.
 * Invalid ops leave the list unchanged. Pure; never mutates input.
 */
export function applyRenderOp(components: readonly Component[], op: unknown): Component[] {
  const parsed = validateRenderOp(op);
  if (!parsed.ok) return [...components];
  const valid = parsed.value;
  switch (valid.op) {
    case "replace":
      return [valid.component];
    case "append":
      return [...components, valid.component];
    case "update": {
      const index = components.findIndex((c) => c.id === valid.id);
      if (index < 0) return [...components];
      const target = components[index];
      if (!target) return [...components];
      const merged: Record<string, unknown> = {
        ...(target as unknown as Record<string, unknown>),
        ...valid.patch,
        type: target.type,
        id: target.id,
      };
      const checked = validateAgentUiComponent(merged);
      if (!checked.ok) return [...components];
      const next = [...components];
      next[index] = checked.value;
      return next;
    }
  }
}

/** Apply a sequence of render ops in order (idempotent by op order). */
export function applyRenderOps(
  components: readonly Component[],
  ops: readonly unknown[],
): Component[] {
  let current: Component[] = [...components];
  for (const op of ops) {
    current = applyRenderOp(current, op);
  }
  return current;
}
