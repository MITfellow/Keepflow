"use client";

import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Sparkle } from "phosphor-react";
import { useMe, useSubscriptions } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { useToast } from "@/components/ui/Feedback";
import { api } from "@/lib/api/client";
import { formatExactDate, formatMoney } from "@/lib/format";

/** AgentStore Plus (brief §9.17): Display headline, price, four benefits, free-trial primary. */
export default function PlusPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const me = useMe();
  const subs = useSubscriptions();
  const active = (subs.data ?? []).find((s) => s.planId === "plus" && s.state === "active");

  const start = async () => {
    try {
      await api.subscribe("plus");
      void queryClient.invalidateQueries({ queryKey: ["subscriptions"] });
      void queryClient.invalidateQueries({ queryKey: ["me"] });
      toast("Plus started. First month free — no charge today.");
    } catch {
      toast("Could not start Plus. Please try again.", { kind: "error" });
    }
  };

  return (
    <>
      <PageHeader title="AgentStore Plus" />
      <div className="mx-auto max-w-2xl">
        <p className="type-display">More agent, less meter-watching.</p>
        <p className="type-body mt-4 text-ink-2">
          Included agents run without per-run charges, and your queue moves first when things get busy.
        </p>
        <p className="type-title-1 mt-6 tabular-nums">
          {formatMoney(1200)}
          <span className="type-subhead font-normal text-ink-2"> per month after the free month</span>
        </p>

        <ul className="mt-8 flex flex-col gap-4">
          {[
            ["Included agents, no per-run fees", "Agents marked Included with Plus run free while you subscribe."],
            ["Priority queue", "Your runs go first when the sandbox is busy."],
            ["Higher caps", "Spending limits sized for serious daily use."],
            ["Cancel in one place", "No dark patterns. Access continues to the end of the paid period."],
          ].map(([title, sub]) => (
            <li key={title} className="flex items-start gap-3">
              <span aria-hidden className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-2">
                <Sparkle size={15} aria-hidden />
              </span>
              <span>
                <span className="type-headline block">{title}</span>
                <span className="type-subhead block text-ink-2">{sub}</span>
              </span>
            </li>
          ))}
        </ul>

        <div className="mt-10">
          {subs.isLoading ? (
            <Skeleton className="h-12 w-56 max-w-full rounded-pill" />
          ) : active ? (
            <p className="type-subhead flex flex-wrap items-center gap-2 text-success" role="status">
              <Check size={17} weight="bold" aria-hidden className="shrink-0" />
              <span>
                Plus is active{active.renewsAt ? ` · renews ${formatExactDate(active.renewsAt)}` : ""}.{" "}
                <Link href="/workspace/billing/subscriptions" className="font-medium text-accent-text underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-accent">
                  Manage Plus in Subscriptions
                </Link>
              </span>
            </p>
          ) : (
            <Button variant="primary" size="large" onClick={() => void start()}>
              Try free for 1 month
            </Button>
          )}
          <p className="type-footnote mt-3 max-w-md text-ink-2">
            Free month, then {formatMoney(1200)}/month. Cancel any time in Workspace → Subscriptions; access continues
            until the period ends.
            {!active && !subs.isLoading ? ` Currently on the ${me.data?.plan ?? "free"} plan.` : ""}
          </p>
        </div>
      </div>
    </>
  );
}
