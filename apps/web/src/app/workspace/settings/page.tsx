"use client";

import * as React from "react";
import { useLocale } from "next-intl";
import { PageHeader } from "@/components/shell/AppShell";
import { SegmentedControl, Switch } from "@/components/ui/Controls";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { GroupedList, GroupedRows, ListRow } from "@/components/patterns/GroupedList";
import { useTheme, type ThemePreference } from "@/lib/theme";
import { useToast } from "@/components/ui/Feedback";

const SETTINGS_KEY = "agentstore-settings";

interface Prefs {
  approvalMode: "ask_every_time" | "ask_risky" | "autonomous";
  autoUpdate: boolean;
  notifRun: boolean;
  notifApproval: boolean;
  notifWeekly: boolean;
  motion: "system" | "reduce";
  autoplay: boolean;
  techDetails: boolean;
}

const DEFAULTS: Prefs = {
  approvalMode: "ask_risky",
  autoUpdate: true,
  notifRun: true,
  notifApproval: true,
  notifWeekly: false,
  motion: "system",
  autoplay: true,
  techDetails: false,
};

function loadPrefs(): Prefs {
  if (typeof window === "undefined") return DEFAULTS;
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...DEFAULTS, ...(JSON.parse(raw) as Partial<Prefs>) } : DEFAULTS;
  } catch {
    return DEFAULTS;
  }
}

/** Settings (brief §9.18): appearance, language, defaults, motion, shortcuts. */
export default function SettingsPage() {
  const { pref: themePref, setPref: setThemePref } = useTheme();
  const locale = useLocale();
  const { toast } = useToast();
  const [prefs, setPrefs] = React.useState<Prefs>(DEFAULTS);
  const [shortcutsOpen, setShortcutsOpen] = React.useState(false);

  React.useEffect(() => {
    setPrefs(loadPrefs());
  }, []);

  const update = (patch: Partial<Prefs>) => {
    setPrefs((cur) => {
      const next = { ...cur, ...patch };
      try {
        window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
      } catch {
        /* storage unavailable */
      }
      if (patch.motion !== undefined) {
        document.documentElement.classList.toggle("reduce-motion", patch.motion === "reduce");
      }
      return next;
    });
    toast("Saved.");
  };

  const setLanguage = (lang: "en" | "hi") => {
    document.cookie = `locale=${lang}; path=/; max-age=${60 * 60 * 24 * 365}; SameSite=Lax`;
    window.location.reload();
  };

  return (
    <>
      <PageHeader title="Settings" />
      <div className="flex max-w-2xl flex-col gap-8">
        <section aria-label="Appearance">
          <h2 className="type-title-3">Appearance</h2>
          <div className="mt-3 flex flex-wrap items-start gap-4">
            <SegmentedControl
              label="Theme"
              options={[
                { value: "light", label: "Light" },
                { value: "dark", label: "Dark" },
                { value: "system", label: "System" },
              ]}
              value={themePref}
              onChange={(v) => setThemePref(v as ThemePreference)}
            />
            <div className="flex gap-2" aria-hidden>
              <span className="block h-10 w-14 rounded-md border border-line bg-white" />
              <span className="block h-10 w-14 rounded-md border border-line-strong bg-black" />
            </div>
          </div>
        </section>

        <section aria-label="Language">
          <h2 className="type-title-3">Language</h2>
          <div className="mt-3">
            <SegmentedControl
              label="Language"
              options={[
                { value: "en", label: "English" },
                { value: "hi", label: "हिंदी (Hindi)" },
              ]}
              value={locale === "hi" ? "hi" : "en"}
              onChange={(v) => setLanguage(v as "en" | "hi")}
            />
          </div>
          <p className="type-footnote mt-2 text-ink-2">
            Hindi is complete for everything shipped so far; new screens join each phase.
          </p>
        </section>

        <GroupedList label="Defaults">
          <GroupedRows>
            <div className="px-4 py-3">
              <p className="type-body font-medium">Default approval mode</p>
              <div className="mt-2 flex flex-col gap-1.5" role="radiogroup" aria-label="Default approval mode">
                {(
                  [
                    ["ask_every_time", "Ask me every time"],
                    ["ask_risky", "Ask me for risky actions (recommended)"],
                    ["autonomous", "Run on its own"],
                  ] as const
                ).map(([v, label]) => (
                  <label key={v} className="flex items-center gap-3 py-1">
                    <input
                      type="radio"
                      name="default-approval"
                      className="radio-input accent-accent"
                      checked={prefs.approvalMode === v}
                      onChange={() => update({ approvalMode: v })}
                    />
                    <span className="type-subhead">{label}</span>
                  </label>
                ))}
              </div>
            </div>
            <PrefRow label="Auto-update agents" value={prefs.autoUpdate} onChange={(v) => update({ autoUpdate: v })} />
          </GroupedRows>
        </GroupedList>

        <GroupedList label="Notifications">
          <GroupedRows>
            <PrefRow label="Run completed" value={prefs.notifRun} onChange={(v) => update({ notifRun: v })} />
            <PrefRow label="Needs your approval" value={prefs.notifApproval} onChange={(v) => update({ notifApproval: v })} />
            <PrefRow label="Weekly summary" value={prefs.notifWeekly} onChange={(v) => update({ notifWeekly: v })} />
          </GroupedRows>
        </GroupedList>

        <GroupedList label="Motion and previews">
          <GroupedRows>
            <div className="flex items-center justify-between gap-3 px-4 py-3">
              <span className="type-body">Motion</span>
              <SegmentedControl
                label="Motion"
                options={[
                  { value: "system", label: "System" },
                  { value: "reduce", label: "Reduce" },
                ]}
                value={prefs.motion}
                onChange={(v) => update({ motion: v as Prefs["motion"] })}
              />
            </div>
            <PrefRow label="Autoplay previews" value={prefs.autoplay} onChange={(v) => update({ autoplay: v })} />
            <PrefRow label="Show technical details in the Run Console" value={prefs.techDetails} onChange={(v) => update({ techDetails: v })} />
          </GroupedRows>
        </GroupedList>

        <GroupedList label="Keyboard">
          <GroupedRows>
            <ListRow
              icon={<span aria-hidden className="type-mono">?</span>}
              title="Keyboard shortcuts"
              onClick={() => setShortcutsOpen(true)}
            />
          </GroupedRows>
        </GroupedList>
      </div>

      <Sheet
        open={shortcutsOpen}
        onOpenChange={setShortcutsOpen}
        title="Keyboard shortcuts"
        footer={
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => setShortcutsOpen(false)}>Done</Button>
          </div>
        }
      >
        <dl className="flex flex-col gap-2.5">
          {[
            ["/", "Focus search"],
            ["Esc", "Close sheets and menus"],
            ["⌘K / Ctrl+K", "Command palette (coming with search upgrade)"],
            ["g then d", "Go to Discover"],
            ["g then a", "Go to Agents"],
            ["g then t", "Go to Teams"],
            ["g then o", "Go to Tools"],
            ["g then s", "Go to Search"],
            ["← →", "Move through preview shelves and stories"],
          ].map(([key, action]) => (
            <div key={key} className="flex items-center justify-between gap-4">
              <dt className="type-mono rounded-md bg-surface-2 px-2 py-1">{key}</dt>
              <dd className="type-subhead flex-1 text-right">{action}</dd>
            </div>
          ))}
        </dl>
      </Sheet>
    </>
  );
}

function PrefRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3">
      <span className="type-body">{label}</span>
      <Switch label={label} checked={value} onCheckedChange={onChange} />
    </div>
  );
}
