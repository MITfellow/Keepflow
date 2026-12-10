/**
 * @agentstore/agent-ui — S-UI component catalogue renderer (SDK M4).
 *
 * Source-first ESM package mirroring @agentstore/ui / @agentstore/contracts:
 * consumers import TypeScript source directly and must transpile it
 * (Next.js `transpilePackages`). Styles are explicit: import
 * "@agentstore/agent-ui/agent-ui.css" once in the host (it uses only
 * var(--*) design tokens — import @agentstore/ui/tokens.css or the
 * host's equivalent token layer first) plus "@agentstore/ui/ui.css"
 * for the underlying @agentstore/ui primitives.
 *
 * Security posture (docs/sdk/06-security-model.md §13): agent payloads
 * are validated against the closed 17-component catalogue before
 * render; all text is untrusted and rendered as React text nodes or a
 * strict allowlist markdown subset — never raw HTML.
 */
export { Markdown } from "./markdown";
export type { MarkdownProps } from "./markdown";

export {
  ArtifactPreview,
  Callout,
  Chart,
  CodeBlock,
  CodeDiff,
  CostSummary,
  DataTable,
  KeyValueList,
  MetricCard,
  ProgressBar,
  StatusBadge,
  StepTimeline,
} from "./display";
export type {
  ArtifactPreviewProps,
  CalloutProps,
  CalloutTone,
  ChartProps,
  CodeBlockProps,
  CodeDiffProps,
  CostSummaryProps,
  DataTableCell,
  DataTableProps,
  KeyValueListProps,
  MetricCardProps,
  ProgressBarProps,
  StatusBadgeProps,
  StatusBadgeTone,
  StepTimelineProps,
  StepTimelineStatus,
} from "./display";

export { ActionRow, ApprovalCard, CitationList, InlineForm } from "./interactive";
export type {
  ActionRowAction,
  ActionRowProps,
  ApprovalCardProps,
  ApprovalRisk,
  CitationListProps,
  InlineFormField,
  InlineFormProps,
} from "./interactive";

export { AgentUiRenderer } from "./renderer";
export type { AgentUiRendererProps } from "./renderer";

export {
  AgentUiComponentSchema,
  AgentUiPayloadSchema,
  applyRenderOp,
  applyRenderOps,
  validateAgentUi,
  validateAgentUiComponent,
  validateRenderOp,
} from "./validate";
export type { ValidateAgentUiResult } from "./validate";

export type {
  AgentUi,
  AgentUiComponentByType,
  AgentUiComponentType,
  ApprovalDecision,
  ArtifactResolution,
  ArtifactResolver,
  ChartKindView,
  CitationItemView,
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
  InlineFormValues,
  RenderOp,
  RenderOpAppend,
  RenderOpReplace,
  RenderOpUpdate,
  UiPayload,
} from "./types";
