/**
 * Agent UI types for @agentstore/agent-ui (SDK M4).
 *
 * Canonical component/payload/op types are imported (type-only, erased
 * at runtime) from the generated ARP spec types in @agentstore/arp-spec
 * (`packages/arp-spec/src/generated-ts/agent-ui.ts`, re-exported from
 * the package root). Runtime validation lives in ./validate.ts as a
 * zod mirror of packages/arp-spec/schemas/agent-ui.schema.json; see
 * that file for the one deliberate tightening (citation URLs must be
 * credential-free https, matching the schema's "plain https link"
 * description and docs/sdk/06-security-model.md §13).
 *
 * Extended host-side prop types (artifact resolution, citation refs,
 * form values) are defined here; they are render-time inputs supplied
 * by the host, never part of the wire schema.
 */
import type {
  Component,
  ComponentActionRow,
  ComponentApprovalCard,
  ComponentArtifactPreview,
  ComponentCallout,
  ComponentChart,
  ComponentCitationList,
  ComponentCodeBlock,
  ComponentCodeDiff,
  ComponentCostSummary,
  ComponentDataTable,
  ComponentInlineForm,
  ComponentKeyValueList,
  ComponentMarkdown,
  ComponentMetricCard,
  ComponentProgressBar,
  ComponentStatusBadge,
  ComponentStepTimeline,
} from "@agentstore/arp-spec";

export type {
  AgentUi,
  Component,
  ComponentActionRow,
  ComponentApprovalCard,
  ComponentArtifactPreview,
  ComponentCallout,
  ComponentChart,
  ComponentCitationList,
  ComponentCodeBlock,
  ComponentCodeDiff,
  ComponentCostSummary,
  ComponentDataTable,
  ComponentInlineForm,
  ComponentKeyValueList,
  ComponentMarkdown,
  ComponentMetricCard,
  ComponentProgressBar,
  ComponentStatusBadge,
  ComponentStepTimeline,
  RenderOp,
  RenderOpAppend,
  RenderOpReplace,
  RenderOpUpdate,
  UiPayload,
} from "@agentstore/arp-spec";

/** The 17 closed-catalogue component type names (S-082). */
export type AgentUiComponentType = Component["type"];

/** Per-component wire shapes, keyed by discriminator. */
export type AgentUiComponentByType = {
  Markdown: ComponentMarkdown;
  CodeBlock: ComponentCodeBlock;
  CodeDiff: ComponentCodeDiff;
  Callout: ComponentCallout;
  CitationList: ComponentCitationList;
  MetricCard: ComponentMetricCard;
  DataTable: ComponentDataTable;
  Chart: ComponentChart;
  KeyValueList: ComponentKeyValueList;
  StatusBadge: ComponentStatusBadge;
  StepTimeline: ComponentStepTimeline;
  ProgressBar: ComponentProgressBar;
  ArtifactPreview: ComponentArtifactPreview;
  CostSummary: ComponentCostSummary;
  ActionRow: ComponentActionRow;
  ApprovalCard: ComponentApprovalCard;
  InlineForm: ComponentInlineForm;
};

/** Values collected by InlineForm / returned to the host on submit. */
export type InlineFormValues = Record<string, string | number | boolean>;

/** Decisions an approval surface can return. */
export type ApprovalDecision = "approved" | "denied";

/**
 * Host-resolved artifact content for ArtifactPreview. The wire schema
 * carries only an artifact_id (display metadata); content is resolved
 * host-side so the renderer never fetches agent-supplied URLs.
 * - `dataUrl`: base64 data URL supplied by the host (images only are
 *   rendered inline; see ArtifactPreview).
 * - `text`: plain text preview (JSON/CSV/text), rendered escaped.
 * - `href` / `downloadHref`: host-approved links (https or same-origin
 *   path) for opening/downloading the artifact.
 */
export interface ArtifactResolution {
  href?: string | undefined;
  dataUrl?: string | undefined;
  text?: string | undefined;
  mediaType?: string | undefined;
  downloadHref?: string | undefined;
}

/** Host callback that resolves an artifact_id to renderable content. */
export type ArtifactResolver = (artifactId: string) => ArtifactResolution | undefined;

/**
 * Citation item as rendered. The wire item is `{label, url?}` with
 * additional properties permitted; hosts may additionally carry a
 * `ref` (artifact/memory/step reference) resolved via `refHref`, or a
 * same-origin `href`. `url` is only rendered when it is a
 * credential-free https URL.
 */
export interface CitationItemView {
  label: string;
  url?: string | undefined;
  href?: string | undefined;
  ref?: string | undefined;
  kind?: string | undefined;
}

/** Chart kinds rendered by <Chart>. The wire schema pins bar|line|pie;
 *  "area" is accepted by the direct component API only and is rejected
 *  by validateAgentUi (renderer-defined extension, host use only). */
export type ChartKindView = "bar" | "line" | "area" | "pie";
