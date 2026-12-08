import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { Checkbox, Chip, Radio, SegmentedControl, Slider, Switch } from "./Controls";
import { SearchField, TextArea, TextField } from "./FormFields";

const meta: Meta = { title: "UI/Controls" };
export default meta;
type Story = StoryObj;

function FormControlsDemo() {
  const [on, setOn] = React.useState(true);
  const [cap, setCap] = React.useState(1200);
  const [free, setFree] = React.useState(true);
  const [segment, setSegment] = React.useState<"a" | "b">("a");
  const [check, setCheck] = React.useState(true);
  const [query, setQuery] = React.useState("");
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: 360 }}>
      <TextField label="Email" placeholder="you@example.com" helperText="We never share your email." />
      <TextField label="Password" type="password" error="That password is too short." defaultValue="short" />
      <TextArea label="Instructions" showCounter maxLength={280} placeholder="How should it work for you?" />
      <SearchField label="Search" placeholder="Search agents" value={query} onChange={setQuery} onCancel={() => setQuery("")} />
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span>Notifications</span>
        <Switch label="Notifications" checked={on} onCheckedChange={setOn} />
      </div>
      <Slider label="Monthly cap" value={cap} onValueChange={setCap} min={0} max={5000} step={100} formatValue={(v) => `$${v / 100}`} />
      <div style={{ display: "flex", gap: 8 }}>
        <Chip selected={free} onSelect={() => setFree(true)}>Free</Chip>
        <Chip selected={!free} onSelect={() => setFree(false)}>Paid</Chip>
      </div>
      <SegmentedControl
        label="Theme"
        options={[
          { value: "a", label: "Light" },
          { value: "b", label: "Dark" },
        ]}
        value={segment}
        onChange={setSegment}
      />
      <label style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <Checkbox label="Email notifications" checked={check} onCheckedChange={setCheck} />
        Email notifications
      </label>
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <Radio label="Ask me for risky actions" checked />
        Ask me for risky actions
      </div>
    </div>
  );
}

export const FormControls: Story = {
  render: () => <FormControlsDemo />,
};
