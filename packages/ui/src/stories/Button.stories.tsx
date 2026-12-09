import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { Button } from "../Button";

const meta: Meta<typeof Button> = {
  title: "UI/Button",
  component: Button,
  args: { children: "Add agent" },
};

export default meta;
type Story = StoryObj<typeof Button>;

export const AllVariants: Story = {
  render: () => (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}>
      <Button variant="primary" size="large">Add agent</Button>
      <Button variant="secondary" size="large">Configure</Button>
      <Button variant="danger" size="large">Remove listing</Button>
      <Button variant="tonal" size="large">Add</Button>
      <Button variant="plain" size="large">See all</Button>
      <Button variant="destructive-plain" size="large">Remove</Button>
    </div>
  ),
};

export const Sizes: Story = {
  render: () => (
    <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
      <Button size="small">Small</Button>
      <Button size="medium">Medium</Button>
      <Button size="large">Large</Button>
    </div>
  ),
};

export const DisabledAndLoading: Story = {
  render: () => (
    <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
      <Button disabled>Disabled</Button>
      <Button loading>Adding</Button>
      <Button variant="danger" loading>
        Removing
      </Button>
    </div>
  ),
};

export const Dark: Story = {
  render: () => (
    <div
      className="dark"
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: 12,
        alignItems: "center",
        background: "var(--bg)",
        color: "var(--text)",
        padding: 24,
        borderRadius: 16,
      }}
    >
      <Button variant="primary" size="large">Add agent</Button>
      <Button variant="secondary" size="large">Configure</Button>
      <Button variant="danger" size="large">Remove listing</Button>
      <Button variant="tonal" size="large">Add</Button>
    </div>
  ),
};
