"use client";

import * as React from "react";
import {
  Compass,
  MagnifyingGlass,
  Robot,
  UsersThree,
  Wrench,
  Warning,
} from "phosphor-react";
import { PageHeader } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/Button";
import { AddButton } from "@/components/ui/AddButton";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import {
  Checkbox,
  Chip,
  Radio,
  SegmentedControl,
  Slider,
  Switch,
} from "@/components/ui/Controls";
import { SearchField, TextArea, TextField } from "@/components/ui/FormFields";
import { ProgressBar, ProgressRing, Skeleton } from "@/components/ui/Progress";
import { Sheet } from "@/components/ui/Sheet";
import { StateBlock, Tooltip, useToast } from "@/components/ui/Feedback";
import { avatarColors, glyphMarkup, type AvatarGlyph } from "@/lib/avatar";
import { useTheme, type ThemePreference } from "@/lib/theme";
import { cn } from "@/lib/cn";

function Section({
  title,
  children,
  first,
}: {
  title: string;
  children: React.ReactNode;
  first?: boolean;
}) {
  return (
    <section className={cn("py-8", !first && "border-t border-line")}>
      <h2 className="type-title-2 mb-4">{title}</h2>
      {children}
    </section>
  );
}

const COLOR_TOKENS: ReadonlyArray<{ name: string; light: string; dark: string; varName: string }> = [
  { name: "--bg", light: "#FFFFFF", dark: "#000000", varName: "var(--bg)" },
  { name: "--bg-grouped", light: "#F5F5F7", dark: "#000000", varName: "var(--bg-grouped)" },
  { name: "--surface", light: "#FFFFFF", dark: "#1C1C1E", varName: "var(--surface)" },
  { name: "--surface-2", light: "#F5F5F7", dark: "#2C2C2E", varName: "var(--surface-2)" },
  { name: "--surface-3", light: "#E8E8ED", dark: "#3A3A3C", varName: "var(--surface-3)" },
  { name: "--line", light: "rgba(0,0,0,.08)", dark: "rgba(255,255,255,.12)", varName: "var(--line)" },
  { name: "--line-strong", light: "rgba(0,0,0,.16)", dark: "rgba(255,255,255,.22)", varName: "var(--line-strong)" },
  { name: "--text", light: "#1D1D1F", dark: "#F5F5F7", varName: "var(--text)" },
  { name: "--text-2", light: "#6E6E73", dark: "#A1A1A6", varName: "var(--text-2)" },
  { name: "--text-3", light: "#8A8A8E", dark: "#6E6E73", varName: "var(--text-3)" },
  { name: "--accent", light: "#0071E3", dark: "#0071E3", varName: "var(--accent)" },
  { name: "--accent-text", light: "#0066CC", dark: "#2997FF", varName: "var(--accent-text)" },
  { name: "--accent-tint", light: "rgba(0,113,227,.10)", dark: "rgba(41,151,255,.16)", varName: "var(--accent-tint)" },
  { name: "--success", light: "#1A7F37", dark: "#30D158", varName: "var(--success)" },
  { name: "--warning", light: "#B25E00", dark: "#FF9F0A", varName: "var(--warning)" },
  { name: "--danger", light: "#D70015", dark: "#FF453A", varName: "var(--danger)" },
];

const TYPE_SAMPLES: ReadonlyArray<{ cls: string; name: string; spec: string; sample: string }> = [
  { cls: "type-display", name: "Display", spec: "56/60 · 700 · −0.03em (hero only)", sample: "Agents that work together" },
  { cls: "type-large-title", name: "Large Title", spec: "34/41 · 700 · −0.022em", sample: "Discover" },
  { cls: "type-title-1", name: "Title 1", spec: "28/34 · 700 · −0.02em", sample: "Ratings and Reviews" },
  { cls: "type-title-2", name: "Title 2", spec: "22/28 · 700 · −0.015em (sections)", sample: "What it can do" },
  { cls: "type-title-3", name: "Title 3", spec: "20/25 · 600", sample: "Permissions and data" },
  { cls: "type-headline", name: "Headline", spec: "17/22 · 600", sample: "Atlas Research" },
  { cls: "type-body", name: "Body", spec: "17/25 · 400", sample: "Reads your inbox and drafts replies for your review." },
  { cls: "type-callout", name: "Callout", spec: "16/21 · 400", sample: "Runs every weekday at 9:00" },
  { cls: "type-subhead", name: "Subhead", spec: "15/20 · 400", sample: "From $0.05 per task · Free trial included" },
  { cls: "type-footnote", name: "Footnote", spec: "13/18 · 400", sample: "2 of 3 trial runs left" },
  { cls: "type-caption", name: "Caption", spec: "12/16 · 500 (minimum size)", sample: "Success rate over 30 days" },
  { cls: "type-mono", name: "Mono", spec: "13/20 · SF Mono / JetBrains Mono", sample: "calendar:read:* · 14:32 remaining" },
];

const SPACING = [4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96, 128] as const;

const GLYPH_GALLERY: readonly AvatarGlyph[] = [
  "ring", "half-ring", "quarter", "bars", "stack", "nodes", "wave", "grid",
  "tri", "cross", "dots", "chevron", "orbit", "steps", "arc", "diamond",
];

export default function DesignSpecimenPage() {
  const { pref, setPref, isDark } = useTheme();
  const { toast } = useToast();
  const [sheetOpen, setSheetOpen] = React.useState(false);
  const [switchOn, setSwitchOn] = React.useState(true);
  const [slider, setSlider] = React.useState(1200);
  const [chipFree, setChipFree] = React.useState(true);
  const [segment, setSegment] = React.useState<"light" | "dark" | "system">(
    (pref ?? "system") as "light" | "dark" | "system",
  );
  const [checkA, setCheckA] = React.useState(true);
  const [checkB, setCheckB] = React.useState(false);
  const [search, setSearch] = React.useState("");
  const [provisioning] = React.useState(0.62);

  const themeMode = (v: string) => {
    const p = v as ThemePreference;
    setSegment(p);
    setPref(p);
  };

  return (
    <>
      <PageHeader title="Design" contextLine="AgentStore design system" />
      <p className="type-body max-w-xl text-ink-2">
        Every token and primitive in both themes. Accent may appear only on the
        primary action, active navigation, links, selected states, and focus
        rings. This page is the Checkpoint&nbsp;1 review surface.
      </p>
      <div className="mt-4">
        <SegmentedControl
          label="Theme"
          options={[
            { value: "light", label: "Light" },
            { value: "dark", label: "Dark" },
            { value: "system", label: "System" },
          ]}
          value={segment}
          onChange={themeMode}
        />
      </div>

      <Section title="Color" first>
        <div className="grid grid-cols-2 gap-x-6 gap-y-4 md:grid-cols-4">
          {COLOR_TOKENS.map((t) => (
            <div key={t.name}>
              <div
                className="mb-1.5 h-12 rounded-md border border-line-strong"
                style={{ background: t.varName }}
              />
              <p className="type-footnote font-medium">{t.name}</p>
              <p className="type-mono text-ink-2">
                {isDark ? t.dark : t.light}
              </p>
            </div>
          ))}
        </div>
        <p className="type-footnote mt-4 text-ink-2">
          Values shown follow the active theme. Every essential pairing targets
          WCAG AA (4.5:1 text, 3:1 large/UI) — automated contrast test lands with
          the unit suite (R-190).
        </p>
      </Section>

      <Section title="Avatar tints and glyphs">
        <div className="mb-4 flex flex-wrap gap-3">
          {[25, 70, 120, 175, 220, 265, 310, 350].map((hue) => {
            const c = avatarColors(hue, isDark ? "dark" : "light");
            return (
              <span
                key={hue}
                className="inline-flex h-16 w-16 items-center justify-center"
                style={{
                  background: c.bg,
                  color: c.glyph,
                  borderRadius: 14,
                  boxShadow: "inset 0 0.5px 0 rgba(255,255,255,0.35)",
                }}
                aria-hidden
              >
                <svg
                  viewBox="0 0 100 100"
                  width={40}
                  height={40}
                  fill="currentColor"
                  stroke="currentColor"
                  dangerouslySetInnerHTML={{ __html: glyphMarkup("ring") }}
                />
              </span>
            );
          })}
        </div>
        <div className="flex flex-wrap gap-3">
          {GLYPH_GALLERY.map((g) => {
            const c = avatarColors(220, isDark ? "dark" : "light");
            return (
              <span
                key={g}
                className="inline-flex h-12 w-12 items-center justify-center"
                style={{
                  background: c.bg,
                  color: c.glyph,
                  borderRadius: "22.37%",
                }}
                aria-hidden
              >
                <svg
                  viewBox="0 0 100 100"
                  width={30}
                  height={30}
                  fill="currentColor"
                  stroke="currentColor"
                  dangerouslySetInnerHTML={{ __html: glyphMarkup(g) }}
                />
              </span>
            );
          })}
        </div>
        <p className="type-footnote mt-3 text-ink-2">
          Eight low-chroma OKLCH tints, picked by hashing the agent id. The only
          multi-hue color in the product.
        </p>
      </Section>

      <Section title="Typography">
        <div className="flex flex-col gap-5">
          {TYPE_SAMPLES.map((s) => (
            <div key={s.name} className="flex flex-col gap-1">
              <p className={cn(s.cls)}>{s.sample}</p>
              <p className="type-caption text-ink-2">
                {s.name} — {s.spec}
              </p>
            </div>
          ))}
        </div>
      </Section>

      <Section title="Spacing, radius, elevation">
        <div className="mb-6 flex flex-col gap-1.5">
          {SPACING.map((px) => (
            <div key={px} className="flex items-center gap-3">
              <span className="type-footnote w-10 text-ink-2 tabular-nums">{px}px</span>
              <span className="h-2 rounded-sm bg-accent" style={{ width: px }} />
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-end gap-6">
          {(["xs", "sm", "md", "lg", "xl"] as const).map((r) => (
            <div key={r} className="flex flex-col items-center gap-1.5">
              <span
                className="block h-14 w-14 bg-surface-2"
                style={{ borderRadius: `var(--radius-${r})` }}
              />
              <span className="type-caption text-ink-2">radius-{r}</span>
            </div>
          ))}
          <div className="flex flex-col items-center gap-1.5">
            <span className="block h-14 w-14 rounded-pill bg-surface-2" />
            <span className="type-caption text-ink-2">pill</span>
          </div>
          {(["e1", "e2", "e3"] as const).map((e) => (
            <div key={e} className="flex flex-col items-center gap-1.5">
              <span
                className="block h-14 w-14 rounded-md bg-surface"
                style={{ boxShadow: `var(--${e})` }}
              />
              <span className="type-caption text-ink-2">{e}</span>
            </div>
          ))}
        </div>
      </Section>

      <Section title="Motion">
        <ul className="type-body flex flex-col gap-1 text-ink-2">
          <li><span className="text-ink">Durations</span> — fast 120ms · base 200ms · slow 320ms · hero 500ms · press 100ms</li>
          <li><span className="text-ink">Easing</span> — standard cubic-bezier(0.2, 0, 0, 1) · exit cubic-bezier(0.4, 0, 1, 1)</li>
          <li><span className="text-ink">Spring</span> — stiffness 300, damping 30, mass 1</li>
          <li><span className="text-ink">Reduced motion</span> — opacity fades ≤150ms, no parallax or auto-advance</li>
        </ul>
      </Section>

      <Section title="Buttons">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" size="large">Add agent</Button>
          <Button variant="tonal" size="large">Add</Button>
          <Button variant="secondary" size="large">Configure</Button>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button variant="plain" size="large">See All</Button>
          <Button variant="destructive-plain" size="large">Remove</Button>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button size="small">Small</Button>
          <Button size="medium">Medium</Button>
          <Button size="large">Large</Button>
          <Button disabled>Disabled</Button>
          <Button loading>Adding</Button>
        </div>
      </Section>

      <Section title="AddButton states">
        <div className="flex flex-wrap items-start gap-4">
          {[
            { label: "idle · tonal", node: <AddButton agentId="spec-1" idleLabel="Add" reserveLabel="Join Waitlist" /> },
            { label: "idle · primary", node: <AddButton agentId="spec-2" idleLabel="Hire" primary size="large" reserveLabel="Hire for $12.00" microLabel="Includes 3 free trial runs" /> },
            { label: "provisioning", node: <AddButton agentId="spec-3" idleLabel="Add" stateOverride={{ status: "provisioning", progress: provisioning }} /> },
            { label: "paused", node: <AddButton agentId="spec-4" idleLabel="Add" stateOverride={{ status: "paused", progress: 0.4 }} /> },
            { label: "ready", node: <AddButton agentId="spec-5" idleLabel="Add" stateOverride={{ status: "ready" }} /> },
            { label: "update", node: <AddButton agentId="spec-6" idleLabel="Add" stateOverride={{ status: "update" }} /> },
            { label: "error", node: <AddButton agentId="spec-7" idleLabel="Add" stateOverride={{ status: "error", reason: "No payment method on file." }} /> },
            { label: "waitlist", node: <AddButton agentId="spec-8" idleLabel="Join Waitlist" reserveLabel="Join Waitlist" /> },
          ].map((cell) => (
            <div key={cell.label} className="flex flex-col items-center gap-1.5">
              {cell.node}
              <span className="type-caption text-ink-2">{cell.label}</span>
            </div>
          ))}
        </div>
      </Section>

      <Section title="Forms">
        <div className="grid gap-6 md:grid-cols-2">
          <div className="flex flex-col gap-5">
            <TextField label="Email" placeholder="you@example.com" helperText="We never share your email." />
            <TextField label="Password" type="password" error="That password is too short. Use at least 12 characters." defaultValue="short" />
            <TextArea label="How should it work for you?" showCounter maxLength={280} placeholder="Instructions for this agent…" />
            <SearchField label="Search" placeholder="Search agents" value={search} onChange={setSearch} onCancel={() => setSearch("")} />
          </div>
          <div className="flex flex-col gap-5">
            <div className="flex items-center justify-between">
              <span className="type-body">Notifications</span>
              <Switch label="Notifications" checked={switchOn} onCheckedChange={setSwitchOn} />
            </div>
            <Slider
              label="Monthly spending cap"
              value={slider}
              onValueChange={setSlider}
              min={0}
              max={5000}
              step={100}
              formatValue={(v) => `$${(v / 100).toFixed(0)}`}
            />
            <div className="flex flex-wrap gap-2">
              <Chip selected={chipFree} onSelect={() => setChipFree(!chipFree)}>Free</Chip>
              <Chip selected={!chipFree} onSelect={() => setChipFree(!chipFree)}>Paid</Chip>
              <Chip selected={false} disabled>Disabled</Chip>
            </div>
            <div className="flex flex-col gap-3">
              <label className="flex items-center gap-3">
                <Checkbox label="Email notifications" checked={checkA} onCheckedChange={setCheckA} />
                <span className="type-body">Email notifications</span>
              </label>
              <label className="flex items-center gap-3">
                <Checkbox label="Weekly digest" checked={checkB} onCheckedChange={setCheckB} />
                <span className="type-body">Weekly digest</span>
              </label>
              <div className="flex items-center gap-3">
                <Radio label="Ask me for risky actions" checked />
                <span className="type-body">Ask me for risky actions <span className="text-ink-2">(recommended)</span></span>
              </div>
              <div className="flex items-center gap-3">
                <Radio label="Ask me every time" checked={false} />
                <span className="type-body">Ask me every time</span>
              </div>
            </div>
          </div>
        </div>
      </Section>

      <Section title="Overlays and feedback">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="tonal" onClick={() => setSheetOpen(true)}>Open sheet</Button>
          <Button
            variant="tonal"
            onClick={() => toast("Added to your workspace")}
          >
            Show toast
          </Button>
          <Tooltip label="Explains exactly what check backs this badge.">
            <Button variant="secondary">Hover for tooltip</Button>
          </Tooltip>
        </div>
        <div className="mt-6 grid gap-6 md:grid-cols-2">
          <div className="flex flex-col gap-3">
            <ProgressBar value={40} label="Upload progress" />
            <ProgressBar label="Loading" />
            <div className="flex items-center gap-4">
              <ProgressRing value={0.7} size={28} label="Adding" />
              <ProgressRing value={0.7} size={44} label="Adding" />
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
            <div className="flex items-center gap-3 pt-1">
              <Skeleton className="h-16 w-16 rounded-xl" />
              <div className="flex flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-4 w-1/3" />
              </div>
            </div>
          </div>
        </div>
        <div className="mt-6 rounded-lg border border-line">
          <StateBlock
            icon={<Warning size={64} weight="light" aria-hidden />}
            title="This agent is no longer available"
            body="Its publisher removed it. Agents you already added keep working until their current version expires."
            action={<Button variant="tonal">Browse agents</Button>}
          />
        </div>
      </Section>

      <Section title="Avatars and icons">
        <div className="mb-6 flex flex-wrap items-end gap-4">
          {([28, 40, 64, 88, 118] as const).map((s) => (
            <div key={s} className="flex flex-col items-center gap-1.5">
              <AgentAvatar agentId={`atlas-research-${s}`} size={s} />
              <span className="type-caption text-ink-2 tabular-nums">{s}px</span>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-6 text-ink">
          <span className="flex items-center gap-2"><Compass size={16} aria-hidden /><span className="type-caption text-ink-2">16</span></span>
          <span className="flex items-center gap-2"><Robot size={20} aria-hidden /><span className="type-caption text-ink-2">20</span></span>
          <span className="flex items-center gap-2"><UsersThree size={24} aria-hidden /><span className="type-caption text-ink-2">24</span></span>
          <span className="flex items-center gap-2"><Wrench size={20} aria-hidden /><span className="type-caption text-ink-2">Phosphor only</span></span>
          <span className="flex items-center gap-2"><MagnifyingGlass size={20} aria-hidden /><span className="type-caption text-ink-2">regular / fill</span></span>
        </div>
      </Section>

      <Sheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        title="Review what Atlas can do"
        description="Specimen sheet"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setSheetOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => setSheetOpen(false)}>Continue</Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">
          A specimen sheet. On mobile it rises from the bottom with a drag
          handle; on desktop it centers at 560px. Focus is trapped inside and
          restored on close.
        </p>
      </Sheet>
    </>
  );
}
