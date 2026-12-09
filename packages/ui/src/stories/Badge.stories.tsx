import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { Badge, LISTING_STATUS_META, StatusDot, type ListingStatus } from "../Badge";

const meta: Meta = { title: "UI/Badge" };
export default meta;
type Story = StoryObj;

function ToneRow() {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "center" }}>
      <Badge tone="success">Live</Badge>
      <Badge tone="warning">Changes requested</Badge>
      <Badge tone="danger">Suspended</Badge>
      <Badge tone="info" pulsing>In review</Badge>
      <Badge tone="neutral">Withdrawn</Badge>
      <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
        <StatusDot tone="success" />
        <span>Dot only (decorative)</span>
      </span>
    </div>
  );
}

export const Tones: Story = {
  render: () => <ToneRow />,
};

export const ListingStatuses: Story = {
  render: () => (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {(Object.keys(LISTING_STATUS_META) as ListingStatus[]).map((status) => {
        const metaForStatus = LISTING_STATUS_META[status];
        return (
          <div key={status} style={{ display: "flex", gap: 12, alignItems: "center" }}>
            <code style={{ width: 160, fontSize: 13 }}>{status}</code>
            <Badge tone={metaForStatus.tone} pulsing={metaForStatus.pulsing}>
              {metaForStatus.label}
            </Badge>
          </div>
        );
      })}
    </div>
  ),
};

export const Dark: Story = {
  render: () => (
    <div
      data-theme="dark"
      style={{
        background: "var(--bg)",
        color: "var(--text)",
        padding: 24,
        borderRadius: 16,
      }}
    >
      <ToneRow />
    </div>
  ),
};
