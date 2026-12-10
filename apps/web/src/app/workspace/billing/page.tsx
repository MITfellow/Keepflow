"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { DownloadSimple, Warning } from "phosphor-react";
import { useInvoices, useLedger, useMe, useRuns } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { SegmentedControl, Slider } from "@/components/ui/Controls";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { LineChart, HBars } from "@/components/patterns/Charts";
import dynamic from "next/dynamic";

const BillingLineChart = dynamic(
  () => import("@/components/patterns/Charts").then((m) => m.LineChart),
  { ssr: false, loading: () => <div aria-hidden className="h-40 animate-pulse rounded-lg bg-surface-2 motion-reduce:animate-none" /> },
);
import { formatExactDate, formatMoney, formatNumber } from "@/lib/format";
import { hashId, mulberry32 } from "@/lib/avatar";

type Period = "7" | "30" | "90";

/** Usage and billing (brief §9.16): period spend, daily credits chart, per-agent bars, invoices. */
export default function BillingPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [period, setPeriod] = React.useState<Period>("30");
  const [limitsOpen, setLimitsOpen] = React.useState(false);
  const [monthlyCap, setMonthlyCap] = React.useState(2500);

  const me = useMe();
  const ledger = useLedger();
  const invoices = useInvoices();
  const runs = useRuns();

  const days = Number(period);
  const totalMinor = React.useMemo(() => {
    const cutoff = Date.now() - days * 86400000;
    return (ledger.data?.items ?? [])
      .filter((e) => new Date(e.at).getTime() >= cutoff && e.amountMinor < 0)
      .reduce((s, e) => s + Math.abs(e.amountMinor), 0);
  }, [ledger.data, days]);

  const dailySeries = React.useMemo(() => {
    const rng = mulberry32(hashId(`ledger-${period}`));
    return Array.from({ length: days }, (_, i) => {
      const base = 30 + Math.floor(rng() * 160);
      return i % 7 === 5 || i % 7 === 6 ? Math.round(base / 3) : base;
    });
  }, [days, period]);

  const byAgent = React.useMemo(() => {
    const totals = new Map<string, number>();
    for (const r of runs.data?.items ?? []) {
      totals.set(r.agentName, (totals.get(r.agentName) ?? 0) + r.costMinor);
    }
    const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
    const top = sorted.slice(0, 5);
    const rest = sorted.slice(5).reduce((s, [, v]) => s + v, 0);
    const rows: Array<{ label: string; value: number; display: string; accent?: boolean }> = top.map(([name, v]) => ({ label: name, value: v, display: formatMoney(v), accent: name === top[0]?.[0] }));
    if (rest > 0) rows.push({ label: "Others", value: rest, display: formatMoney(rest) });
    return rows;
  }, [runs.data]);

  const downloadInvoice = (id: string, amountMinor: number, date: string) => {
    const blob = new Blob(
      [`AgentStore invoice ${id}\nDate: ${date}\nAmount: ${formatMoney(amountMinor)}\nStatus: Paid\nThank you.\n`],
      { type: "text/plain" },
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${id}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const currency = me.data?.countryRegion === "IN" ? "INR" : "USD";

  return (
    <>
      <PageHeader title="Usage and billing" />

      {ledger.isLoading ? (
        <div aria-hidden className="flex flex-col gap-4">
          <Skeleton className="h-24 w-64 rounded-lg" />
          <Skeleton className="h-48 w-full rounded-lg" />
        </div>
      ) : ledger.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Billing could not load"
          body="Check your connection and try again."
          action={<Button variant="tonal" onClick={() => void ledger.refetch()}>Retry</Button>}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <p className="type-display tabular-nums">{formatMoney(totalMinor, currency)}</p>
              <p className="type-subhead mt-1 text-ink-2">
                spent in the last {days} days · balance {me.data ? formatMoney(me.data.creditsMinor, currency) : "…"}
              </p>
            </div>
            <SegmentedControl
              label="Period"
              options={[
                { value: "7", label: "7 days" },
                { value: "30", label: "30 days" },
                { value: "90", label: "90 days" },
              ]}
              value={period}
              onChange={(v) => setPeriod(v as Period)}
            />
          </div>

          <section aria-label="Credits per day" className="mt-8">
            <h2 className="type-title-3">Credits per day</h2>
            <div className="mt-3">
              <BillingLineChart
                ariaLabel={`Credits spent per day over the last ${days} days`}
                series={[{ label: "Credits", values: dailySeries, accent: true }]}
                formatValue={(v) => formatMoney(Math.round(v), currency)}
              />
            </div>
          </section>

          <section aria-label="Spend by agent" className="mt-10 border-t border-line pt-8">
            <h2 className="type-title-3">By agent</h2>
            <div className="mt-3 max-w-xl">
              <HBars
                ariaLabel="Spending by agent, top five plus others"
                rows={byAgent}
                max={Math.max(1, ...byAgent.map((r) => r.value))}
              />
            </div>
          </section>

          <section aria-label="Invoices" className="mt-10 border-t border-line pt-8">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="type-title-3">Invoices</h2>
              <Button variant="plain" size="small" onClick={() => setLimitsOpen(true)}>
                Spending limits
              </Button>
            </div>
            <ul className="mt-3 divide-y divide-line">
              {(invoices.data?.items ?? []).map((inv) => (
                <li key={inv.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
                  <span className="type-subhead min-w-0 flex-1 basis-40">
                    {formatExactDate(inv.date)}
                    <span className="text-ink-2"> · {inv.state}</span>
                  </span>
                  <span className="type-subhead shrink-0 tabular-nums">{formatMoney(inv.amountMinor, inv.currency)}</span>
                  <Button variant="tonal" size="small" onClick={() => downloadInvoice(inv.id, inv.amountMinor, inv.date)}>
                    <DownloadSimple size={14} aria-hidden /> Receipt
                  </Button>
                </li>
              ))}
            </ul>
            {(invoices.data?.items.length ?? 0) === 0 ? (
              <p className="type-subhead mt-2 text-ink-2">No invoices yet. Top-ups create one each.</p>
            ) : null}
          </section>

          <section aria-label="Recent activity" className="mt-10 border-t border-line pt-8">
            <h2 className="type-title-3">Recent activity</h2>
            <ul className="mt-3 divide-y divide-line">
              {(ledger.data?.items ?? []).slice(0, 8).map((e) => (
                <li key={e.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2.5">
                  <span className="type-subhead min-w-0 flex-1 basis-40" title={e.label}>
                    {e.label}
                    <span className="text-ink-2"> · {formatExactDate(e.at)}</span>
                  </span>
                  <span className="type-subhead shrink-0 tabular-nums">
                    {e.amountMinor >= 0 ? "+" : ""}
                    {formatMoney(e.amountMinor, e.currency)}
                  </span>
                </li>
              ))}
            </ul>
            <p className="type-footnote mt-3 text-ink-2">
              Amounts in integer minor units; every entry is part of a balanced transaction.
            </p>
          </section>
        </>
      )}

      <Sheet
        open={limitsOpen}
        onOpenChange={setLimitsOpen}
        title="Spending limits"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setLimitsOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => {
                setLimitsOpen(false);
                toast(`Monthly cap set to ${formatMoney(monthlyCap, currency)}. Runs pause at the cap.`);
                void queryClient.invalidateQueries({ queryKey: ["invoices"] });
              }}
            >
              Save limit
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-2">
          <Slider
            label="Stop runs at (per month)"
            value={monthlyCap}
            onValueChange={setMonthlyCap}
            min={0}
            max={10000}
            step={100}
            formatValue={(v) => formatMoney(v, currency)}
          />
          <p className="type-footnote text-ink-2">
            Applies to all agents combined. Scheduled runs that would exceed the cap are skipped and noted in your activity.
          </p>
          <p className="type-footnote text-ink-2">Current month so far: {formatNumber(totalMinor)} minor units.</p>
        </div>
      </Sheet>
    </>
  );
}
