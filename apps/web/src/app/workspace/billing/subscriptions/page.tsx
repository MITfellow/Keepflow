"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Warning } from "phosphor-react";
import { useSubscriptions } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { api } from "@/lib/api/client";
import { formatExactDate, formatMoney } from "@/lib/format";
import type { Subscription } from "@/lib/api/contract";

/** Subscriptions (brief §9.16): active/expired groups, manage sheet with plain consequence lines. */
export default function SubscriptionsPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const subs = useSubscriptions();
  const [manage, setManage] = React.useState<Subscription | null>(null);
  const [confirmCancel, setConfirmCancel] = React.useState(false);

  const list = subs.data ?? [];
  const active = list.filter((s) => s.state === "active" || s.state === "cancelled");
  const expired = list.filter((s) => s.state === "expired");

  const cancel = async () => {
    if (!manage) return;
    try {
      await api.cancelSubscription(manage.id);
      void queryClient.invalidateQueries({ queryKey: ["subscriptions"] });
      void queryClient.invalidateQueries({ queryKey: ["me"] });
      setConfirmCancel(false);
      setManage(null);
      toast("Cancelled. You keep access until the period ends.");
    } catch {
      toast("Could not cancel. Please try again.", { kind: "error" });
    }
  };

  return (
    <>
      <PageHeader title="Subscriptions" />
      {subs.isLoading ? (
        <div aria-hidden className="flex flex-col gap-3">
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-24 w-full rounded-xl" />
          ))}
        </div>
      ) : subs.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Subscriptions could not load"
          body="Check your connection and try again."
          action={<Button variant="tonal" onClick={() => void subs.refetch()}>Retry</Button>}
        />
      ) : (
        <>
          <section aria-label="Active subscriptions">
            <h2 className="type-title-3">Active</h2>
            {active.length === 0 ? (
              <p className="type-subhead mt-2 text-ink-2">No active subscriptions. Pay-per-run pricing still works.</p>
            ) : (
              <ul className="mt-3 flex flex-col gap-3">
                {active.map((s) => (
                  <li key={s.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-line p-4">
                    <div className="min-w-0 flex-1">
                      <p className="type-headline">{s.planName}</p>
                      <p className="type-subhead tabular-nums text-ink-2">
                        {formatMoney(s.priceMinor, s.currency)} / month
                        {s.state === "cancelled" && s.cancelAt
                          ? ` · keeps access until ${formatExactDate(s.cancelAt)}`
                          : s.renewsAt
                            ? ` · renews ${formatExactDate(s.renewsAt)}`
                            : ""}
                      </p>
                    </div>
                    {s.state === "active" ? (
                      <Button variant="tonal" size="small" onClick={() => setManage(s)}>Manage</Button>
                    ) : (
                      <span className="type-footnote text-ink-2">Cancelled</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {expired.length > 0 ? (
            <section aria-label="Expired subscriptions" className="mt-10 border-t border-line pt-8">
              <h2 className="type-title-3">Expired</h2>
              <ul className="mt-3 flex flex-col gap-3">
                {expired.map((s) => (
                  <li key={s.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-line p-4 opacity-70">
                    <div className="min-w-0 flex-1">
                      <p className="type-headline">{s.planName}</p>
                      <p className="type-subhead tabular-nums text-ink-2">
                        {formatMoney(s.priceMinor, s.currency)} / month · ended {s.cancelAt ? formatExactDate(s.cancelAt) : "earlier"}
                      </p>
                    </div>
                    <Button
                      variant="tonal"
                      size="small"
                      onClick={async () => {
                        try {
                          await api.subscribe(s.planId);
                          void queryClient.invalidateQueries({ queryKey: ["subscriptions"] });
                          toast(`${s.planName} restarted.`);
                        } catch {
                          toast("Could not restart. Please try again.", { kind: "error" });
                        }
                      }}
                    >
                      Restart
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section aria-label="Available plans" className="mt-10 border-t border-line pt-8">
            <h2 className="type-title-3">Available plans</h2>
            <div className="mt-3 grid gap-3 md:grid-cols-3">
              {[
                { id: "plus", name: "AgentStore Plus", price: 1200, lines: ["Included agents, no per-run fees", "Priority run queue"] },
                { id: "pro", name: "Pro", price: 2900, lines: ["Everything in Plus", "Higher spending caps"] },
                { id: "team", name: "Team", price: 5900, lines: ["Shared workspace", "Member roles and audit"] },
              ].map((plan) => (
                <div key={plan.id} className="rounded-xl border border-line p-4">
                  <p className="type-title-3">{plan.name}</p>
                  <p className="type-title-1 mt-1 tabular-nums">{formatMoney(plan.price)}<span className="type-subhead font-normal text-ink-2"> / month</span></p>
                  <ul className="mt-2 flex flex-col gap-1">
                    {plan.lines.map((l) => (
                      <li key={l} className="type-subhead text-ink-2">{l}</li>
                    ))}
                  </ul>
                  <Button
                    variant="tonal"
                    className="mt-4 w-full"
                    onClick={async () => {
                      try {
                        await api.subscribe(plan.id);
                        void queryClient.invalidateQueries({ queryKey: ["subscriptions"] });
                        toast(`${plan.name} started. First month free on Plus.`);
                      } catch {
                        toast("Could not start the plan. Please try again.", { kind: "error" });
                      }
                    }}
                  >
                    Start {plan.name}
                  </Button>
                </div>
              ))}
            </div>
          </section>
        </>
      )}

      <Sheet
        open={Boolean(manage) && !confirmCancel}
        onOpenChange={(o) => !o && setManage(null)}
        title={manage ? `Manage ${manage.planName}` : "Manage"}
        footer={
          <div className="flex justify-between gap-2">
            <Button variant="destructive-plain" onClick={() => setConfirmCancel(true)}>Cancel subscription</Button>
            <Button variant="primary" onClick={() => setManage(null)}>Done</Button>
          </div>
        }
      >
        {manage ? (
          <div className="flex flex-col gap-3">
            <p className="type-body text-ink-2">
              {manage.planName} at {formatMoney(manage.priceMinor, manage.currency)} per month.
              {manage.renewsAt ? ` Renews ${formatExactDate(manage.renewsAt)}.` : ""}
            </p>
            <p className="type-subhead">Change plan from the plans list below your subscriptions.</p>
          </div>
        ) : null}
      </Sheet>

      <Sheet
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        title="Cancel this subscription?"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setConfirmCancel(false)}>Keep it</Button>
            <Button variant="destructive-plain" onClick={() => void cancel()}>Cancel subscription</Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">
          You keep access until {manage?.renewsAt ? formatExactDate(manage.renewsAt) : "the end of this period"}.
          Nothing is charged again after that.
        </p>
      </Sheet>
    </>
  );
}
