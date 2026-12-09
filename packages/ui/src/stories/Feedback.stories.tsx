import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { Button } from "../Button";
import { ProgressBar, ProgressRing, Skeleton, Spinner } from "../Progress";
import { useToast } from "../Toast";

const meta: Meta = { title: "UI/Feedback" };
export default meta;
type Story = StoryObj;

function ProgressDemo() {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16, width: 320 }}>
      <ProgressBar value={40} label="Upload progress" />
      <ProgressBar label="Loading" />
      <div style={{ display: "flex", gap: 16, alignItems: "center" }}>
        <ProgressRing value={0.7} size={28} label="Adding" />
        <ProgressRing value={0.7} size={44} label="Adding">
          <span style={{ fontSize: 11, fontWeight: 600 }}>70%</span>
        </ProgressRing>
        <ProgressRing size={44} label="Working" />
        <Spinner size={20} label="Loading agents" />
        <Spinner size={28} label="Loading agents" />
      </div>
      <Skeleton style={{ height: 16, width: "75%" }} />
      <Skeleton style={{ height: 16, width: "50%" }} />
      <Skeleton style={{ height: 64 }} />
    </div>
  );
}

function ToastDemo() {
  const { toast } = useToast();
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
      <Button variant="tonal" onClick={() => toast("Added to your workspace")}>
        Success
      </Button>
      <Button
        variant="tonal"
        onClick={() => toast("Could not save. Your draft is kept locally.", { kind: "error" })}
      >
        Error
      </Button>
      <Button
        variant="tonal"
        onClick={() =>
          toast("View release v1.4.0", {
            kind: "info",
            actionLabel: "View",
            onAction: () => toast("Opening release…", { kind: "info" }),
          })
        }
      >
        With action
      </Button>
    </div>
  );
}

export const ProgressAndSkeletons: Story = {
  render: () => <ProgressDemo />,
};

export const Toasts: Story = {
  render: () => <ToastDemo />,
};

export const Dark: Story = {
  render: () => (
    <div
      className="dark"
      style={{ background: "var(--bg)", color: "var(--text)", padding: 24, borderRadius: 16 }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
        <ProgressDemo />
        <ToastDemo />
      </div>
    </div>
  ),
};
