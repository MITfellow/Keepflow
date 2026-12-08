import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { Button } from "./Button";
import { Sheet } from "./Sheet";
import { StateBlock, useToast } from "./Feedback";
import { ProgressBar, ProgressRing, Skeleton } from "./Progress";
import { Warning } from "phosphor-react";

const meta: Meta = { title: "UI/Feedback & Sheet" };
export default meta;
type Story = StoryObj;

function SheetDemo() {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <Button variant="tonal" onClick={() => setOpen(true)}>Open sheet</Button>
      <Sheet
        open={open}
        onOpenChange={setOpen}
        title="Review what Atlas can do"
        footer={
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <Button variant="plain" onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => setOpen(false)}>Continue</Button>
          </div>
        }
      >
        <p>Permissions in plain language, grouped calmly. On mobile this rises as a draggable sheet; on desktop it centers.</p>
      </Sheet>
    </>
  );
}

export const SheetDemoStory: Story = {
  render: () => <SheetDemo />,
};

function ToastDemo() {
  const { toast } = useToast();
  return (
    <Button variant="tonal" onClick={() => toast("Added to your workspace")}>
      Show toast
    </Button>
  );
}

export const ToastDemoStory: Story = {
  render: () => <ToastDemo />,
};

export const ProgressAndSkeletons: Story = {
  render: () => (
    <div style={{ display: "flex", flexDirection: "column", gap: 16, width: 320 }}>
      <ProgressBar value={40} label="Upload progress" />
      <ProgressBar label="Loading" />
      <div style={{ display: "flex", gap: 16, alignItems: "center" }}>
        <ProgressRing value={0.7} size={28} label="Adding" />
        <ProgressRing value={0.7} size={44} label="Adding" />
      </div>
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-4 w-1/2" />
    </div>
  ),
};

export const EmptyState: Story = {
  render: () => (
    <StateBlock
      icon={<Warning size={64} weight="light" aria-hidden />}
      title="This agent is no longer available"
      body="Its publisher removed it. Agents you already added keep working until their current version expires."
      action={<Button variant="tonal">Browse agents</Button>}
    />
  ),
};
