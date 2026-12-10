"use client";

import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { ListChecks, Warning } from "phosphor-react";
import { useApprovals } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { ApprovalBlock } from "@/components/domain/RunTimeline";
import { api } from "@/lib/api/client";
import { formatExactDate } from "@/lib/format";

/** Pending approvals (brief §9.16): same approval block as the console. */
export default function ApprovalsPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const approvals = useApprovals();

  const decide = async (id: string, decision: "approved" | "edited" | "denied") => {
    try {
      await api.decideApproval(id, decision);
      void queryClient.invalidateQueries({ queryKey: ["approvals"] });
      toast(decision === "denied" ? "Denied. The run will stop at this step." : "Approved. The run continues.");
    } catch {
      toast("Could not record your decision.", { kind: "error" });
    }
  };

  return (
    <>
      <PageHeader title="Pending approvals" />
      {approvals.isLoading ? (
        <div aria-hidden className="flex flex-col gap-4">
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-48 w-full rounded-xl" />
          ))}
        </div>
      ) : approvals.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Approvals could not load"
          body="Check your connection and try again."
          action={<Button variant="tonal" onClick={() => void approvals.refetch()}>Retry</Button>}
        />
      ) : (approvals.data?.length ?? 0) === 0 ? (
        <StateBlock
          icon={<ListChecks size={64} weight="light" aria-hidden />}
          title="Nothing waiting"
          body="When an agent needs your approval, it appears here — and in the run itself."
          action={
            <Button asChild variant="tonal">
              <Link href="/workspace/runs">Open runs</Link>
            </Button>
          }
        />
      ) : (
        <div className="console-col mx-auto flex flex-col gap-4">
          {approvals.data!.map((a) => (
            <div key={a.id}>
              <ApprovalBlock
                approval={{
                  approvalId: a.id,
                  title: a.title,
                  preview: a.preview,
                  details: a.details,
                  risk: a.risk,
                  expiresAt: new Date(a.expiresAt).getTime(),
                }}
                onDecide={(d) => void decide(a.id, d)}
              />
              <p className="type-footnote mt-1.5 flex flex-wrap items-center gap-x-1 px-1 text-ink-2">
                Asked {formatExactDate(a.expiresAt)} ·{" "}
                <Link href={`/runs/${a.runId}`} className="inline-flex min-h-11 items-center px-1 font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
                  Open the run
                </Link>
              </p>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
