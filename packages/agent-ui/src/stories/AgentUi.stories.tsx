import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { AgentUiRenderer } from "../renderer";
import { ApprovalCard } from "../interactive";
import type { Component } from "../types";

const meta: Meta = { title: "Agent UI/Renderer" };
export default meta;
type Story = StoryObj;

const SAMPLE: Component[] = [
  { type: "Markdown", text: "# Summary\n\nThe agent found **three** sources. See [the docs](https://example.com/docs)." },
  { type: "Callout", text: "Two sources disagreed on the date; both are shown in the table.", tone: "warning" },
  { type: "MetricCard", label: "Sources read", value: 12 },
  { type: "DataTable", columns: ["Source", "Confidence"], rows: [["Example News", 0.9], ["Docs", 0.8], ["Blog", null]] },
  { type: "Chart", chart_type: "bar", title: "Scores", data: { labels: ["News", "Docs", "Blog"], values: [9, 8, 4] } },
  { type: "KeyValueList", items: [{ key: "Model", value: "balanced" }, { key: "Region", value: "EU" }] },
  { type: "StatusBadge", label: "Completed", tone: "success" },
  { type: "StepTimeline", steps: [{ label: "Search", status: "completed" }, { label: "Read", status: "running", detail: "Reading page 2 of 3…" }] },
  { type: "ProgressBar", value: 62, label: "Research progress" },
  { type: "CostSummary", amount_minor: 1250, currency: "USD", label: "Run cost" },
  { type: "CodeBlock", code: "const total = 12 + 8;", language: "ts" },
  { type: "CodeDiff", diff: "@@ -1 +1 @@\n-const old = true;\n+const current = true;" },
  { type: "CitationList", items: [{ label: "Example News article", url: "https://example.com/news" }, { label: "Internal note" }] },
  { type: "ArtifactPreview", artifact_id: "art-1", media_type: "application/json", name: "result.json" },
];

export const AllComponents: Story = {
  render: () => <AgentUiRenderer components={SAMPLE} resolveArtifact={() => ({ text: '{"ok":true}' })} />,
};

export const InvalidPayloadRendersNothing: Story = {
  render: () => (
    <AgentUiRenderer
      components={[
        { type: "MetricCard", label: "Hidden", value: 1 },
        { type: "Widget", text: "nope" },
      ]}
    />
  ),
};

function ApprovalDemo() {
  const [decision, setDecision] = React.useState<string>("No decision yet");
  return (
    <div>
      <ApprovalCard
        approval_id="appr-demo"
        prompt="Send the summary email?"
        risk="medium"
        preview="Here is the summary you asked for."
        scopes={["mail.send"]}
        expiresAt={Date.now() + 15 * 60_000}
        onApproval={(id, next) => setDecision(`${id} -> ${next}`)}
      />
      <p aria-live="polite">Last decision: {decision}</p>
    </div>
  );
}

export const ApprovalCardState: Story = {
  render: () => <ApprovalDemo />,
};
