import * as React from "react";
import {
  ActionRow,
  ApprovalCard,
  CitationList,
  InlineForm,
} from "./interactive";
import {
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
import { Markdown } from "./markdown";
import type {
  ApprovalDecision,
  ArtifactResolver,
  CitationItemView,
  Component,
  InlineFormValues,
} from "./types";
import { validateAgentUi } from "./validate";

export interface AgentUiRendererProps {
  /**
   * A UiPayload ({ui_schema_version, components}) or a bare component
   * array. Validated at runtime before anything renders: an invalid
   * payload renders only an aria-labelled note (never partial output).
   */
  components: unknown;
  /** ActionRow activations; action ids round-trip to the agent. */
  onAction?: ((actionId: string, componentId?: string) => void) | undefined;
  /** ApprovalCard decisions, bound to the approval_id. */
  onApproval?: ((approvalId: string, decision: ApprovalDecision) => void) | undefined;
  /** InlineForm submissions (values return via input.provided). */
  onSubmit?: ((formId: string, values: InlineFormValues) => void) | undefined;
  /** Citation ref activations when no href resolves. */
  onCitation?: ((ref: string, kind?: string | undefined) => void) | undefined;
  /** Resolve a citation ref to a host-approved href. */
  refHref?: ((ref: string) => string | undefined) | undefined;
  /** Resolve artifact_ids to host-supplied preview content. */
  resolveArtifact?: ArtifactResolver | undefined;
  className?: string | undefined;
}

function renderComponent(
  component: Component,
  index: number,
  props: AgentUiRendererProps,
): React.ReactNode {
  const key = component.id ?? `${component.type}-${index}`;
  switch (component.type) {
    case "Markdown":
      return <Markdown key={key} id={component.id} text={component.text} />;
    case "CodeBlock":
      return (
        <CodeBlock key={key} id={component.id} code={component.code} language={component.language} />
      );
    case "CodeDiff":
      return (
        <CodeDiff key={key} id={component.id} diff={component.diff} language={component.language} />
      );
    case "Callout":
      return <Callout key={key} id={component.id} text={component.text} tone={component.tone} />;
    case "CitationList":
      return (
        <CitationList
          key={key}
          id={component.id}
          items={component.items as unknown as CitationItemView[]}
          refHref={props.refHref}
          onCitation={props.onCitation}
        />
      );
    case "MetricCard":
      return (
        <MetricCard
          key={key}
          id={component.id}
          label={component.label}
          value={component.value}
          unit={component.unit}
        />
      );
    case "DataTable":
      return (
        <DataTable key={key} id={component.id} columns={component.columns} rows={component.rows} />
      );
    case "Chart":
      return (
        <Chart
          key={key}
          id={component.id}
          chart_type={component.chart_type}
          data={component.data}
          title={component.title}
        />
      );
    case "KeyValueList":
      return <KeyValueList key={key} id={component.id} items={component.items} />;
    case "StatusBadge":
      return (
        <StatusBadge key={key} id={component.id} label={component.label} tone={component.tone} />
      );
    case "StepTimeline":
      return <StepTimeline key={key} id={component.id} steps={component.steps} />;
    case "ProgressBar":
      return (
        <ProgressBar key={key} id={component.id} value={component.value} label={component.label} />
      );
    case "ArtifactPreview":
      return (
        <ArtifactPreview
          key={key}
          id={component.id}
          artifact_id={component.artifact_id}
          media_type={component.media_type}
          name={component.name}
          resolved={props.resolveArtifact?.(component.artifact_id)}
        />
      );
    case "CostSummary":
      return (
        <CostSummary
          key={key}
          id={component.id}
          amount_minor={component.amount_minor}
          currency={component.currency}
          label={component.label}
        />
      );
    case "ActionRow":
      return (
        <ActionRow
          key={key}
          id={component.id}
          actions={component.actions}
          onAction={
            props.onAction ? (actionId) => props.onAction?.(actionId, component.id) : undefined
          }
        />
      );
    case "ApprovalCard":
      // Agent-authored approval surface. Hosts should treat the
      // host-rendered ApprovalCard (same component, host-fed props) as
      // authoritative for real decisions (T-24); this wiring still
      // routes through the host's onApproval unchanged.
      return (
        <ApprovalCard
          key={key}
          id={component.id}
          approval_id={component.approval_id}
          prompt={component.prompt}
          scopes={component.scopes}
          onApproval={props.onApproval}
        />
      );
    case "InlineForm":
      return (
        <InlineForm
          key={key}
          id={component.id}
          form_id={component.form_id}
          fields={component.fields}
          onSubmit={
            props.onSubmit ? (values) => props.onSubmit?.(component.form_id, values) : undefined
          }
        />
      );
  }
}

/**
 * Render a validated S-UI component list. Invalid payloads render a
 * single explanatory note and nothing from the payload (S-082: reject
 * before render, never partially rendered).
 */
export function AgentUiRenderer(props: AgentUiRendererProps) {
  const result = React.useMemo(() => validateAgentUi(props.components), [props.components]);

  if (!result.ok) {
    return (
      <div
        role="note"
        aria-label="Agent interface unavailable"
        className={`asui asui-invalid${props.className ? ` ${props.className}` : ""}`}
      >
        <p>
          This agent interface could not be displayed because it did not match the expected
          format. Nothing from it was shown.
        </p>
      </div>
    );
  }

  return (
    <div className={`asui-renderer${props.className ? ` ${props.className}` : ""}`}>
      {result.value.components.map((component, index) => renderComponent(component, index, props))}
    </div>
  );
}
