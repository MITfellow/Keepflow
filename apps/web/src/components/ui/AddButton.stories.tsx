import type { Meta, StoryObj } from "@storybook/react";
import { AddButton } from "@/components/ui/AddButton";

const meta: Meta<typeof AddButton> = {
  title: "UI/AddButton",
  component: AddButton,
};

export default meta;
type Story = StoryObj<typeof AddButton>;

export const AllStates: Story = {
  render: () => (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 20, alignItems: "flex-start" }}>
      <AddButton agentId="story-add" idleLabel="Add" reserveLabel="Join Waitlist" />
      <AddButton agentId="story-hire" idleLabel="Hire" primary size="large" reserveLabel="Hire for $12.00" microLabel="Includes 3 free trial runs" />
      <AddButton agentId="story-prov" idleLabel="Add" stateOverride={{ status: "provisioning", progress: 0.62 }} />
      <AddButton agentId="story-pause" idleLabel="Add" stateOverride={{ status: "paused", progress: 0.4 }} />
      <AddButton agentId="story-ready" idleLabel="Add" stateOverride={{ status: "ready" }} />
      <AddButton agentId="story-update" idleLabel="Add" stateOverride={{ status: "update" }} />
      <AddButton agentId="story-error" idleLabel="Add" stateOverride={{ status: "error", reason: "No payment method on file." }} />
      <AddButton agentId="story-wait" idleLabel="Join Waitlist" reserveLabel="Join Waitlist" />
    </div>
  ),
};
