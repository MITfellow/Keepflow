import type { Meta, StoryObj } from "@storybook/react";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { AVATAR_HUES } from "@/lib/avatar";

const meta: Meta = { title: "UI/AgentAvatar" };
export default meta;
type Story = StoryObj;

export const Sizes: Story = {
  render: () => (
    <div style={{ display: "flex", alignItems: "flex-end", gap: 16 }}>
      {([28, 40, 64, 88, 118, 160] as const).map((s) => (
        <div key={s} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
          <AgentAvatar agentId={`atlas-${s}`} size={s} />
          <span style={{ fontSize: 12 }}>{s}px</span>
        </div>
      ))}
    </div>
  ),
};

export const Tints: Story = {
  render: () => (
    <div style={{ display: "flex", gap: 12 }}>
      {AVATAR_HUES.map((hue) => (
        <div key={hue} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6 }}>
          <AgentAvatar agentId={`hue-${hue}-agent`} size={64} />
          <span style={{ fontSize: 12 }}>h{hue}</span>
        </div>
      ))}
    </div>
  ),
};
