"use client";

import * as React from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { Pause, Play, Robot, Trash, Warning } from "phosphor-react";
import { useInstallations } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { SegmentedControl } from "@/components/ui/Controls";
import { SearchField } from "@/components/ui/FormFields";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { Sheet } from "@/components/ui/Sheet";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { api } from "@/lib/api/client";
import { cn } from "@/lib/cn";

/** My Agents (brief §9.16): segmented All/Active/Paused, search, status rows. */
export default function MyAgentsPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [filter, setFilter] = React.useState<"all" | "active" | "paused">("all");
  const [query, setQuery] = React.useState("");
  const [removeTarget, setRemoveTarget] = React.useState<{ id: string; name: string } | null>(null);
  const installations = useInstallations();

  const items = (installations.data ?? []).filter((i) => {
    if (filter !== "all" && i.state !== filter) return false;
    if (query && !i.agentName.toLowerCase().includes(query.toLowerCase())) return false;
    return true;
  });

  const patch = async (id: string, body: Record<string, unknown>, done: string) => {
    try {
      await api.patchInstallation(id, body);
      void queryClient.invalidateQueries({ queryKey: ["installations"] });
      toast(done);
    } catch {
      toast("Could not update. Please try again.", { kind: "error" });
    }
  };

  const remove = async () => {
    if (!removeTarget) return;
    const { id, name } = removeTarget;
    try {
      await api.removeInstallation(id);
      void queryClient.invalidateQueries({ queryKey: ["installations"] });
      setRemoveTarget(null);
      toast(`${name} removed from your workspace.`);
    } catch {
      toast("Could not remove. Please try again.", { kind: "error" });
    }
  };

  return (
    <>
      <PageHeader title="My Agents" />
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedControl
          label="Agent state"
          options={[
            { value: "all", label: "All" },
            { value: "active", label: "Active" },
            { value: "paused", label: "Paused" },
          ]}
          value={filter}
          onChange={(v) => setFilter(v as "all" | "active" | "paused")}
        />
        <div className="min-w-44 flex-1 sm:max-w-xs">
          <SearchField label="Search my agents" placeholder="Search my agents" value={query} onChange={setQuery} onCancel={() => setQuery("")} />
        </div>
      </div>

      {installations.isLoading ? (
        <div aria-hidden className="mt-6 flex flex-col gap-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex items-center gap-3">
              <Skeleton className="h-12 w-12 rounded-xl" />
              <Skeleton className="h-5 flex-1" />
              <Skeleton className="h-9 w-24 rounded-pill" />
            </div>
          ))}
        </div>
      ) : installations.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Your agents could not load"
          body="Check your connection and try again."
          action={<Button variant="tonal" onClick={() => void installations.refetch()}>Retry</Button>}
        />
      ) : items.length === 0 ? (
        <StateBlock
          icon={<Robot size={64} weight="light" aria-hidden />}
          title={query || filter !== "all" ? "No agents match" : "No agents yet"}
          body="Agents you add appear here with their status and settings."
          action={
            query || filter !== "all" ? (
              <Button
                variant="tonal"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                }}
              >
                Show all agents
              </Button>
            ) : (
              <Button asChild variant="tonal">
                <Link href="/agents">Browse agents</Link>
              </Button>
            )
          }
        />
      ) : (
        <ul className="mt-4 divide-y divide-line">
          {items.map((inst) => (
            <li key={inst.id} className="flex flex-wrap items-center gap-3 py-3">
              <AgentAvatar agentId={inst.agentSlug} size={40} />
              <div className="min-w-0 flex-1">
                <p className="type-headline truncate">
                  <Link href={`/workspace/agents/${inst.agentSlug}`} className="focus-visible:outline-2 focus-visible:outline-accent">
                    {inst.agentName}
                  </Link>
                </p>
                <p className="type-footnote flex items-center gap-1.5 text-ink-2">
                  <span
                    aria-hidden
                    className={cn("block h-1.5 w-1.5 rounded-full", inst.state === "active" ? "bg-success" : "bg-ink-3")}
                  />
                  {inst.state === "active" ? "Active" : "Paused"} · v{inst.version}
                  {inst.updateAvailable ? " · Update available" : ""}
                </p>
              </div>
              <span className="flex flex-wrap gap-2 max-sm:ml-12 max-sm:basis-full">
                <Button
                  variant="tonal"
                  size="small"
                  onClick={() =>
                    void patch(
                      inst.id,
                      { state: inst.state === "active" ? "paused" : "active" },
                      inst.state === "active" ? "Paused." : "Resumed.",
                    )
                  }
                >
                  {inst.state === "active" ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}
                  {inst.state === "active" ? "Pause" : "Resume"}
                </Button>
                <Button variant="destructive-plain" size="small" onClick={() => setRemoveTarget({ id: inst.id, name: inst.agentName })}>
                  <Trash size={14} aria-hidden /> Remove
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}

      <Sheet
        open={Boolean(removeTarget)}
        onOpenChange={(o) => !o && setRemoveTarget(null)}
        title={removeTarget ? `Remove ${removeTarget.name}?` : "Remove agent"}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="plain" onClick={() => setRemoveTarget(null)}>Keep agent</Button>
            <Button variant="destructive-plain" onClick={() => void remove()}>Remove agent</Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">
          {removeTarget?.name} will be removed from your workspace. Its schedule, files, and
          settings will be deleted, and it will no longer run. Past runs and charges stay in
          your history and audit log. You can add it again any time.
        </p>
      </Sheet>
    </>
  );
}
