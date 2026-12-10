"use client";

import * as React from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Warning, X } from "phosphor-react";
import { useAgent, useInstallations } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Button } from "@/components/ui/Button";
import { TextArea } from "@/components/ui/FormFields";
import { FileDropzone, type DroppedFile } from "@/components/ui/FileDropzone";
import { Radio, SegmentedControl, Slider, Switch } from "@/components/ui/Controls";
import { PermissionGroups } from "@/components/domain/Permissions";
import { Sheet } from "@/components/ui/Sheet";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { api } from "@/lib/api/client";
import { formatMoney } from "@/lib/format";
import { cn } from "@/lib/cn";

type ScheduleKind = "once" | "hourly" | "daily" | "weekly" | "trigger";

function scheduleSummary(kind: ScheduleKind, time: string): string {
  switch (kind) {
    case "once":
      return `Runs once at ${time}`;
    case "hourly":
      return "Runs every hour";
    case "daily":
      return `Runs daily at ${time}`;
    case "weekly":
      return `Runs every weekday at ${time}`;
    case "trigger":
      return "Runs when triggered by an event you choose";
  }
}

/**
 * Configure (brief §9.9): grouped sections, sticky save bar, no
 * autosave. Route param accepts an installation id or agent slug.
 */
export default function ConfigurePage() {
  const params = useParams<{ id: string }>();
  const id = params.id ?? "";
  const router = useRouter();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const installations = useInstallations();
  const inst = (installations.data ?? []).find((i) => i.id === id || i.agentSlug === id);
  const agent = useAgent(inst?.agentSlug ?? id);

  const [instructions, setInstructions] = React.useState("");
  const [scheduleKind, setScheduleKind] = React.useState<ScheduleKind>("weekly");
  const [scheduleTime, setScheduleTime] = React.useState("09:00");
  const [approvalMode, setApprovalMode] = React.useState<"ask_every_time" | "ask_risky" | "autonomous">("ask_risky");
  const [spendCap, setSpendCap] = React.useState(500);
  const [domains, setDomains] = React.useState<string[]>([]);
  const [domainDraft, setDomainDraft] = React.useState("");
  const [notifRun, setNotifRun] = React.useState(true);
  const [notifApproval, setNotifApproval] = React.useState(true);
  const [notifWeekly, setNotifWeekly] = React.useState(false);
  const [files, setFiles] = React.useState<DroppedFile[]>([]);
  const [confirmRemove, setConfirmRemove] = React.useState(false);
  const [baseline, setBaseline] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (agent.data && baseline === null) {
      setApprovalMode(agent.data.defaultApprovalMode);
      setBaseline(snapshot());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.data]);

  const snapshot = () =>
    JSON.stringify({
      instructions,
      scheduleKind,
      scheduleTime,
      approvalMode,
      spendCap,
      domains,
      notifRun,
      notifApproval,
      notifWeekly,
    });

  const dirty = baseline !== null && snapshot() !== baseline;

  const save = async () => {
    if (!inst) return;
    try {
      await api.patchInstallation(inst.id, {
        approvalMode,
        spendCapMinor: spendCap,
        customInstructions: instructions,
        schedule: { kind: scheduleKind, time: scheduleTime, label: scheduleSummary(scheduleKind, scheduleTime) },
        allowedDomains: domains,
        notifications: { runCompleted: notifRun, approvalNeeded: notifApproval, weeklySummary: notifWeekly },
      });
      setBaseline(snapshot());
      void queryClient.invalidateQueries({ queryKey: ["installations"] });
      toast("Saved. Changes apply to future runs.");
    } catch {
      toast("Could not save. Your changes are still here — try again.", { kind: "error" });
    }
  };

  const discard = () => {
    if (agent.data) setApprovalMode(agent.data.defaultApprovalMode);
    setSpendCap(500);
    setDomains([]);
    setNotifRun(true);
    setNotifApproval(true);
    setNotifWeekly(false);
    setBaseline(snapshot());
    toast("Changes discarded.");
  };

  const togglePause = async () => {
    if (!inst) return;
    const next = inst.state === "active" ? "paused" : "active";
    try {
      await api.patchInstallation(inst.id, { state: next });
      void queryClient.invalidateQueries({ queryKey: ["installations"] });
      toast(next === "paused" ? `${inst.agentName} paused. It will not run until you resume it.` : `${inst.agentName} resumed.`);
    } catch {
      toast("Could not update. Please try again.", { kind: "error" });
    }
  };

  const remove = async () => {
    if (!inst) return;
    try {
      await api.removeInstallation(inst.id);
      void queryClient.invalidateQueries({ queryKey: ["installations"] });
      setConfirmRemove(false);
      toast("Removed from your workspace.");
      router.push("/workspace/agents");
    } catch {
      toast("Could not remove. Please try again.", { kind: "error" });
    }
  };

  if (installations.isLoading || agent.isLoading) {
    return (
      <>
        <PageHeader title="Configure" />
        <p className="type-subhead text-ink-2">Loading…</p>
      </>
    );
  }

  if (!inst || !agent.data) {
    return (
      <>
        <PageHeader title="Configure" />
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Not in your workspace"
          body="This agent is not added yet. Add it first, then configure how it works for you."
          action={
            <Button asChild variant="tonal">
              <Link href="/agents">Browse agents</Link>
            </Button>
          }
        />
      </>
    );
  }

  const a = agent.data;
  const hasSpend = a.permissions.some((p) => p.scope.toLowerCase().includes("money"));

  return (
    <>
      <PageHeader title="Configure" />
      <div className="flex items-center gap-4">
        <AgentAvatar agentId={a.avatarSeed} size={64} />
        <div>
          <h2 className="type-title-2">{a.name}</h2>
          <p className="type-subhead text-ink-2">
            {inst.state === "paused" ? "Paused" : "Active"} · Version {inst.version}
          </p>
        </div>
      </div>

      <div className="mt-10 flex max-w-2xl flex-col gap-10 pb-28">
        <section aria-label="Instructions">
          <h3 className="type-title-3">Instructions</h3>
          <div className="mt-3">
            <TextArea
              label="How should it work for you?"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              showCounter
              maxLength={8000}
              placeholder="Tone, priorities, things to always include…"
            />
          </div>
        </section>

        <section aria-label="Knowledge">
          <h3 className="type-title-3">Knowledge</h3>
          <p className="type-subhead mt-1 text-ink-2">Files this agent may read. Stored scoped to your workspace.</p>
          <div className="mt-3">
            <FileDropzone label="Add knowledge files" onChange={setFiles} />
          </div>
          {files.length > 0 ? (
            <p className="type-footnote mt-2 text-ink-2" aria-live="polite">
              {files.filter((f) => f.progress >= 100).length} of {files.length} files ready
            </p>
          ) : null}
        </section>

        <section aria-label="Schedule">
          <h3 className="type-title-3">Schedule</h3>
          <div className="shelf-scroll -mx-0 mt-3 overflow-x-auto pb-1">
            <SegmentedControl
              label="Schedule"
              options={[
                { value: "once", label: "Once" },
                { value: "hourly", label: "Hourly" },
                { value: "weekly", label: "Weekly" },
                { value: "daily", label: "Daily" },
                { value: "trigger", label: "On trigger" },
              ] as Array<{ value: ScheduleKind; label: string }>}
              value={scheduleKind}
              onChange={setScheduleKind}
            />
          </div>
          {scheduleKind !== "hourly" && scheduleKind !== "trigger" ? (
            <label className="mt-3 flex items-center gap-3">
              <span className="type-subhead">Time</span>
              <input
                type="time"
                value={scheduleTime}
                onChange={(e) => setScheduleTime(e.target.value)}
                className="h-11 rounded-md bg-surface-2 px-3 type-subhead tabular-nums focus:outline-none focus:ring-2 focus:ring-accent"
              />
            </label>
          ) : null}
          <p className="type-subhead mt-2 text-ink-2" aria-live="polite">
            {scheduleSummary(scheduleKind, scheduleTime)}
          </p>
        </section>

        <section aria-label="Permissions">
          <h3 className="type-title-3">Permissions</h3>
          <div className="mt-2">
            <PermissionGroups permissions={a.permissions} />
          </div>
        </section>

        <section aria-label="Approval mode">
          <h3 className="type-title-3">Approval mode</h3>
          <div className="mt-3 flex flex-col gap-2">
            {(
              [
                { v: "ask_every_time", title: "Ask me every time", sub: "You approve every action." },
                { v: "ask_risky", title: "Ask me for risky actions", sub: "Recommended. Routine work flows." },
                { v: "autonomous", title: "Run on its own", sub: "No approvals, inside your caps and permissions." },
              ] as const
            ).map((opt) => (
              <label
                key={opt.v}
                className={cn(
                  "flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors duration-fast",
                  approvalMode === opt.v ? "border-accent bg-accent-tint" : "border-line hover:bg-surface-2",
                )}
              >
                <input
                  type="radio"
                  name="approval-mode"
                  className="sr-only"
                  checked={approvalMode === opt.v}
                  onChange={() => setApprovalMode(opt.v)}
                />
                <span className="mt-0.5"><Radio label={opt.title} checked={approvalMode === opt.v} /></span>
                <span>
                  <span className="type-headline">{opt.title}</span>
                  <span className="type-subhead block text-ink-2">{opt.sub}</span>
                </span>
              </label>
            ))}
          </div>
        </section>

        {hasSpend ? (
          <section aria-label="Spending limit">
            <h3 className="type-title-3">Spending limit</h3>
            <div className="mt-3 max-w-sm">
              <Slider
                label="Cap per run"
                value={spendCap}
                onValueChange={setSpendCap}
                min={0}
                max={2000}
                step={10}
                formatValue={(m) => formatMoney(m, a.pricing.currency ?? "USD")}
              />
            </div>
          </section>
        ) : null}

        <section aria-label="Allowed domains">
          <h3 className="type-title-3">Allowed domains</h3>
          <p className="type-subhead mt-1 text-ink-2">Sites this agent may visit. Empty means public web rules apply.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {domains.map((d) => (
              <span key={d} className="inline-flex min-h-11 items-center gap-1 rounded-pill bg-surface-2 pr-1 pl-3 type-mono">
                <span className="max-w-44 truncate">{d}</span>
                <button
                  type="button"
                  aria-label={`Remove ${d}`}
                  onClick={() => setDomains(domains.filter((x) => x !== d))}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-ink-2 hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <X size={14} weight="bold" aria-hidden />
                </button>
              </span>
            ))}
          </div>
          <form
            className="mt-3 flex max-w-md gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const v = domainDraft.trim().toLowerCase();
              if (v && !domains.includes(v)) setDomains([...domains, v]);
              setDomainDraft("");
            }}
          >
            <label htmlFor="domain-input" className="sr-only">Add a domain</label>
            <input
              id="domain-input"
              value={domainDraft}
              onChange={(e) => setDomainDraft(e.target.value)}
              placeholder="example.com"
              className="h-11 flex-1 rounded-md bg-surface-2 px-3 type-mono placeholder:text-ink-3 focus:outline-none focus:ring-2 focus:ring-accent"
            />
            <Button type="submit" variant="tonal" disabled={!domainDraft.trim()}>
              Add
            </Button>
          </form>
        </section>

        <section aria-label="Notifications">
          <h3 className="type-title-3">Notifications</h3>
          <div className="mt-3 flex flex-col divide-y divide-line">
            {[
              { label: "Run completed", value: notifRun, set: setNotifRun },
              { label: "Needs your approval", value: notifApproval, set: setNotifApproval },
              { label: "Weekly summary", value: notifWeekly, set: setNotifWeekly },
            ].map((row) => (
              <div key={row.label} className="flex items-center justify-between py-3">
                <span className="type-body">{row.label}</span>
                <Switch label={row.label} checked={row.value} onCheckedChange={row.set} />
              </div>
            ))}
          </div>
        </section>

        <section aria-label="Danger zone" className="border-t border-line pt-6">
          <h3 className="type-title-3 text-danger">Danger zone</h3>
          <div className="mt-3 flex flex-col divide-y divide-line">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
              <span className="type-body min-w-0 flex-1">
                {inst.state === "paused" ? "Resume this agent" : "Pause this agent"}
                <span className="type-footnote block text-ink-2">
                  {inst.state === "paused" ? "It can run again on its schedule." : "It will not run until you resume it. Nothing is deleted."}
                </span>
              </span>
              <Button variant="secondary" onClick={() => void togglePause()}>
                {inst.state === "paused" ? "Resume" : "Pause"}
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
              <span className="type-body min-w-0 flex-1">
                Remove from your workspace
                <span className="type-footnote block text-ink-2">
                  Deletes its schedule, files, and settings. Past runs stay in your history.
                </span>
              </span>
              <Button variant="destructive-plain" onClick={() => setConfirmRemove(true)}>
                Remove
              </Button>
            </div>
          </div>
        </section>
      </div>

      {/* Sticky save bar */}
      <div
        aria-hidden={!dirty}
        className={cn(
          "fixed inset-x-0 bottom-0 z-nav border-t border-line bg-bar px-4 py-3 pb-safe backdrop-blur-xl transition-transform duration-base ease-standard motion-reduce:transition-none md:left-auto md:right-6 md:bottom-6 md:w-[420px] md:rounded-xl md:border md:shadow-e2",
          dirty ? "translate-y-0" : "pointer-events-none translate-y-full",
        )}
        style={{ backdropFilter: "blur(20px) saturate(180%)" }}
      >
        <div className="flex items-center justify-between gap-3">
          <span className="type-subhead font-medium" role="status">
            {dirty ? "Unsaved changes" : ""}
          </span>
          <span className="flex gap-2">
            <Button variant="plain" onClick={discard} tabIndex={dirty ? 0 : -1}>Discard</Button>
            <Button variant="primary" onClick={() => void save()} tabIndex={dirty ? 0 : -1}>Save changes</Button>
          </span>
        </div>
      </div>

      <Sheet
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={`Remove ${a.name}?`}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setConfirmRemove(false)}>Keep agent</Button>
            <Button variant="destructive-plain" onClick={() => void remove()}>Remove agent</Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">
          {a.name} will be removed from your workspace and will no longer run. Its schedule,
          files, and settings will be deleted. Past runs and charges stay in your history and
          audit log. You can add it again any time.
        </p>
      </Sheet>
    </>
  );
}
