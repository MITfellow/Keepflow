import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { TextField, TextArea } from "../TextField";
import { Select } from "../Select";
import { Checkbox } from "../Checkbox";
import { Button } from "../Button";

const meta: Meta = { title: "UI/Form Controls" };
export default meta;
type Story = StoryObj;

function TextFieldStates() {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: 360 }}>
      <TextField label="Email" placeholder="you@example.com" hint="We never share your email." />
      <TextField label="Support URL" required placeholder="https://example.com/support" />
      <TextField label="Password" type="password" error="That password is too short. Use at least 12 characters." defaultValue="short" />
      <TextField label="Listing name" defaultValue="Atlas" disabled />
    </div>
  );
}

function SelectDemo() {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: 360 }}>
      <Select label="Pricing model" placeholder="Choose a model" defaultValue="free" hint="You can change this before publishing.">
        <option value="free">Free</option>
        <option value="per_run">Per run</option>
        <option value="subscription">Subscription</option>
      </Select>
      <Select label="Region" error="Choose a region to continue." defaultValue="">
        <option value="">Select region</option>
        <option value="eu">Europe</option>
        <option value="us">United States</option>
      </Select>
    </div>
  );
}

function CheckboxDemo() {
  const [email, setEmail] = React.useState(true);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16, width: 360 }}>
      <Checkbox label="Email notifications" hint="Weekly summary of runs and billing." checked={email} onChange={(e) => setEmail(e.target.checked)} />
      <Checkbox label="Select all matching" indeterminate />
      <Checkbox label="Required consent" required error="Accept to continue." />
      <Checkbox label="Disabled option" checked disabled />
    </div>
  );
}

function TextAreaDemo() {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, width: 360 }}>
      <TextArea label="Instructions" showCounter maxLength={280} placeholder="How should it work for you?" hint="Shown to reviewers, not published verbatim." />
      <TextArea label="Description" error="Description is too short. Add what this agent does." defaultValue="Short." />
    </div>
  );
}

function FormControlsDemo() {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
      <TextFieldStates />
      <SelectDemo />
      <CheckboxDemo />
      <TextAreaDemo />
      <div style={{ display: "flex", gap: 12 }}>
        <Button variant="secondary">Save draft</Button>
        <Button variant="primary" size="large">Submit for review</Button>
      </div>
    </div>
  );
}

export const TextFields: Story = {
  render: () => <TextFieldStates />,
};

export const Selects: Story = {
  render: () => <SelectDemo />,
};

export const Checkboxes: Story = {
  render: () => <CheckboxDemo />,
};

export const TextAreas: Story = {
  render: () => <TextAreaDemo />,
};

export const Dark: Story = {
  render: () => (
    <div
      className="dark"
      style={{ background: "var(--bg)", color: "var(--text)", padding: 24, borderRadius: 16 }}
    >
      <FormControlsDemo />
    </div>
  ),
};
