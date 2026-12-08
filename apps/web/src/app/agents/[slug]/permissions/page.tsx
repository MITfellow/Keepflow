"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { CaretRight } from "phosphor-react";
import { useAgent } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { PermissionGroups } from "@/components/domain/Permissions";
import { summarizePermissions } from "@/lib/permission-summary";

/** Full permission details (brief §9.6.8): every scope, risk, justification, patterns. */
export default function PermissionsPage() {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? "";
  const agent = useAgent(slug);
  const a = agent.data;

  if (agent.isLoading || !a) {
    return (
      <>
        <PageHeader title="Permissions" />
        <div aria-hidden className="flex flex-col gap-3">
          <Skeleton className="h-8 w-1/3" />
          <Skeleton className="h-24 w-full rounded-lg" />
          <Skeleton className="h-24 w-full rounded-lg" />
        </div>
      </>
    );
  }

  return (
    <>
      <PageHeader title="Permissions" />
      <div className="flex items-center gap-4">
        <AgentAvatar agentId={a.avatarSeed} size={64} />
        <div>
          <h2 className="type-title-2">{a.name}</h2>
          <p className="type-subhead text-ink-2">by {a.publisher.name}</p>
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
                <div key={k} className="flex items-center justify-between gap-4 py-3">
                  <span className="type-headline">{k}</span>
                  <span className="type-subhead text-ink-2">{v}</span>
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
        <Button asChild variant="tonal" className="mt-3">
          <Link href={`/agents/${a.slug}`}>
            Back to {a.name}
            <CaretRight size={15} aria-hidden />
          </Link>
        </Button>
      </div>
    </>
  );
}
