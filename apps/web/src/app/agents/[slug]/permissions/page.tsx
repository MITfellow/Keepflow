"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { CaretRight, Warning } from "phosphor-react";
import { useAgent } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { PermissionGroups } from "@/components/domain/Permissions";
import { summarizePermissions } from "@/lib/permission-summary";

/** Full permission details (brief §9.6.8): every scope, risk, justification, patterns. */
export default function PermissionsPage() {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? "";
  const agent = useAgent(slug);
  const a = agent.data;

  if (agent.isError || (!agent.isLoading && !a)) {
    return (
      <>
        <PageHeader title="Permissions" />
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Agent could not load"
          body="Check your connection and try again, or browse the store to find it again."
          action={<Button variant="tonal" onClick={() => void agent.refetch()}>Retry</Button>}
        />
      </>
    );
  }

  if (agent.isLoading || !a) {
    return (
      <>
        <PageHeader title="Permissions" />
        <div aria-hidden className="flex flex-col gap-3">
          <Skeleton className="h-8 w-1/3" />
          <Skeleton className="h-24 w-full rounded-lg" />
          <Skeleton className="h-24 w-full rounded-lg" />
        </div>
        <span role="status" className="sr-only">Loading permissions</span>
      </>
    );
  }

  return (
    <>
      <PageHeader title="Permissions" />
      <div className="flex items-center gap-4">
        <AgentAvatar agentId={a.avatarSeed} size={64} className="shrink-0" />
        <div className="min-w-0">
          <h2 className="type-title-2 [overflow-wrap:anywhere]">{a.name}</h2>
          <p className="type-subhead text-ink-2 [overflow-wrap:anywhere]">
            by {a.publisher.name}
            {a.publisher.verified ? " · Verified by AgentStore" : " · Not verified by AgentStore"}
          </p>
        </div>
      </div>
      <p className="type-body mt-5 max-w-2xl">{summarizePermissions(a.permissions)}</p>
      <p className="type-subhead mt-2 max-w-2xl text-ink-2">
        Permissions are deny-by-default, scoped to exactly what this agent needs, and revocable any time from your workspace. Anything marked “Always asks you first” pauses for your approval every time.
      </p>
      <div className="mt-6 max-w-3xl">
        <PermissionGroups
          permissions={a.permissions}
          dataRows={
            <>
              {[
                ["Kept for", a.dataHandling.retention === "none" ? "No retention period" : a.dataHandling.retention === "30d" ? "30 days" : "Indefinitely"],
                ["Shared with third parties", a.dataHandling.thirdPartySharing ? (a.dataHandling.sharedWith ?? []).join(", ") || "Yes" : "No"],
                ["Used to train models", a.dataHandling.usedForTraining ? "Yes" : "No"],
              ].map(([k, v]) => (
                <div key={k} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3">
                  <span className="type-headline shrink-0">{k}</span>
                  <span className="type-subhead min-w-0 text-right text-ink-2 [overflow-wrap:anywhere]">{v}</span>
                </div>
              ))}
            </>
          }
        />
      </div>
      <div className="mt-8 max-w-3xl rounded-lg bg-surface-2 p-4">
        <p className="type-subhead">
          Want a different setup? Permissions can be narrowed after adding — open Configure from your workspace, or change them any time later.
        </p>
        <Button asChild variant="tonal" className="mt-3 max-w-full">
          <Link href={`/agents/${a.slug}`}>
            Back to agent overview
            <CaretRight size={15} aria-hidden className="shrink-0" />
          </Link>
        </Button>
      </div>
    </>
  );
}
