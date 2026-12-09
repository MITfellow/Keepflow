import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { StatusTimeline, type StatusTimelineStage } from "../StatusTimeline";

const meta: Meta = { title: "UI/StatusTimeline" };
export default meta;
type Story = StoryObj;

const STAGES: StatusTimelineStage[] = [
  {
    id: "submitted",
    label: "Submitted for review",
    tone: "neutral",
    actor: "Publisher (Owner)",
    at: "2026-12-08T09:12:00Z",
    atLabel: "Dec 8, 2026, 9:12 AM UTC",
    relativeLabel: "1d ago",
    explanation: "Release v1.4.0 submitted with manifest, permissions, and pricing.",
  },
  {
    id: "in-review",
    label: "In review",
    tone: "info",
    pulsing: true,
    actor: "Reviewer",
    at: "2026-12-08T10:03:00Z",
    atLabel: "Dec 8, 2026, 10:03 AM UTC",
    relativeLabel: "1d ago",
    explanation: "With reviewers. The listing is not visible yet.",
  },
  {
    id: "changes",
    label: "Changes requested",
    tone: "warning",
    actor: "Reviewer",
    at: "2026-12-08T15:40:00Z",
    atLabel: "Dec 8, 2026, 3:40 PM UTC",
    relativeLabel: "1d ago",
    explanation: "Reviewer asked for fixes: declare the new email permission in plain words.",
    detail: (
      <p style={{ margin: 0 }}>
        New permission: can send email. Add it to the listing permissions list before resubmitting.
      </p>
    ),
  },
  {
    id: "resubmitted",
    label: "Submitted for review",
    tone: "neutral",
    actor: "Publisher (Owner)",
    at: "2026-12-09T08:20:00Z",
    atLabel: "Dec 9, 2026, 8:20 AM UTC",
    relativeLabel: "2h ago",
    explanation: "Resubmitted as v1.4.1 with the permission declared.",
  },
  {
    id: "live",
    label: "Live — rolling out 40%",
    tone: "success",
    actor: "Reviewer",
    at: "2026-12-09T10:00:00Z",
    atLabel: "Dec 9, 2026, 10:00 AM UTC",
    relativeLabel: "38m ago",
    explanation: "Approved and serving to 40% of new installs. Existing installs stay on v1.3.0.",
    detail: (
      <p style={{ margin: 0 }}>
        Rollout: 40% of installs. Pausing the rollout keeps current installs on v1.4.1 and stops
        new installs from receiving it.
      </p>
    ),
  },
];

function TimelineDemo() {
  return (
    <div style={{ width: "min(640px, 92vw)" }}>
      <StatusTimeline stages={STAGES} />
    </div>
  );
}

export const ReleaseTimeline: Story = {
  render: () => <TimelineDemo />,
};

export const Dark: Story = {
  render: () => (
    <div
      className="dark"
      style={{ background: "var(--bg)", color: "var(--text)", padding: 24, borderRadius: 16 }}
    >
      <TimelineDemo />
    </div>
  ),
};
