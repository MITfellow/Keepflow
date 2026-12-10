"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CreditCard, Plus, Trash, Warning } from "phosphor-react";
import { useMe, usePaymentMethods } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { api } from "@/lib/api/client";
import { formatMoney } from "@/lib/format";

/**
 * Payment methods (brief §9.16): saved cards as provider references
 * only. Adding goes through a hosted-fields wrapper — raw card inputs
 * never exist in our DOM. In mock mode the "hosted" step simulates the
 * provider returning a test card reference.
 */
export default function PaymentMethodsPage() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const me = useMe();
  const methods = usePaymentMethods();
  const [addOpen, setAddOpen] = React.useState(false);
  const [adding, setAdding] = React.useState(false);
  const [removeTarget, setRemoveTarget] = React.useState<{ id: string; brand: string; last4: string; isDefault?: boolean } | null>(null);

  const remove = async () => {
    if (!removeTarget) return;
    try {
      await api.deletePaymentMethod(removeTarget.id);
      void queryClient.invalidateQueries({ queryKey: ["paymentMethods"] });
      setRemoveTarget(null);
      toast("Payment method removed.");
    } catch {
      toast("Could not remove. Please try again.", { kind: "error" });
    }
  };

  const simulateHostedAdd = () => {
    if (process.env["NEXT_PUBLIC_API_BASE_URL"]) {
      // Real mode: never fake a provider save (launch gate M-1).
      setAddOpen(false);
      toast("Saving cards through the payment provider is not connected yet.", { kind: "error" });
      return;
    }
    setAdding(true);
    setTimeout(() => {
      setAdding(false);
      setAddOpen(false);
      toast("Card saved by your payment provider (demo). It can be charged within your caps.");
      void queryClient.invalidateQueries({ queryKey: ["paymentMethods"] });
    }, 900);
  };

  return (
    <>
      <PageHeader title="Payment methods" />
      <p className="type-subhead max-w-xl text-ink-2">
        Cards are stored by your payment provider. We keep only a brand and the last four digits —
        never raw numbers.
      </p>

      {methods.isLoading ? (
        <div aria-hidden className="mt-6 flex flex-col gap-3">
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-16 w-full rounded-xl" />
          ))}
        </div>
      ) : methods.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Payment methods could not load"
          body="Check your connection and try again."
          action={<Button variant="tonal" onClick={() => void methods.refetch()}>Retry</Button>}
        />
      ) : (
        <>
          <ul className="mt-6 flex max-w-xl flex-col divide-y divide-line rounded-xl border border-line">
            {(methods.data?.items ?? []).map((m) => (
              <li key={m.id} className="flex items-center gap-3 px-4 py-3">
                <span aria-hidden className="flex h-10 w-10 items-center justify-center rounded-md bg-surface-2">
                  <CreditCard size={19} aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="type-headline block">
                    {m.brand} <span className="tabular-nums">•• {m.last4}</span>
                  </span>
                  <span className="type-footnote block text-ink-2 tabular-nums">
                    {m.expMonth && m.expYear ? `Expires ${String(m.expMonth).padStart(2, "0")}/${m.expYear}` : m.provider}
                    {m.isDefault ? " · Default" : ""}
                  </span>
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${m.brand} ending ${m.last4}`}
                  onClick={() => setRemoveTarget({ id: m.id, brand: m.brand, last4: m.last4, isDefault: m.isDefault })}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-ink-2 transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <Trash size={17} aria-hidden />
                </button>
              </li>
            ))}
            {(methods.data?.items.length ?? 0) === 0 ? (
              <li className="px-4 py-6 text-center">
                <p className="type-subhead text-ink-2">No saved cards. Add one to use paid agents and top-ups.</p>
              </li>
            ) : null}
          </ul>

          <Button variant="tonal" className="mt-4" onClick={() => setAddOpen(true)}>
            <Plus size={16} aria-hidden /> Add a card
          </Button>

          <p className="type-footnote mt-6 max-w-xl text-ink-2">
            Balance {me.data ? formatMoney(me.data.creditsMinor, me.data.countryRegion === "IN" ? "INR" : "USD") : "…"}. Top-ups use saved cards only after re-authentication.
          </p>
        </>
      )}

      <Sheet
        open={addOpen}
        onOpenChange={setAddOpen}
        title="Add a card"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setAddOpen(false)}>Cancel</Button>
            <Button variant="primary" loading={adding} onClick={simulateHostedAdd}>
              Save card securely
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          <p className="type-body text-ink-2">
            Your card details go straight to the payment provider’s hosted fields — they never
            touch this page. In this demo, the provider returns a test card reference.
          </p>
          <div aria-hidden className="rounded-lg border border-dashed border-line-strong p-4">
            <p className="type-footnote text-ink-2">Hosted card fields would appear here.</p>
            <div className="mt-2 flex gap-2">
              <span className="h-9 flex-1 rounded-md bg-surface-2" />
              <span className="h-9 w-20 rounded-md bg-surface-2" />
              <span className="h-9 w-16 rounded-md bg-surface-2" />
            </div>
          </div>
        </div>
      </Sheet>

      <Sheet
        open={Boolean(removeTarget)}
        onOpenChange={(o) => !o && setRemoveTarget(null)}
        title="Remove this card?"
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="plain" onClick={() => setRemoveTarget(null)}>Keep card</Button>
            <Button variant="destructive-plain" onClick={() => void remove()}>Remove card</Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">
          {removeTarget ? (
            <>
              <span className="font-medium text-ink">
                {removeTarget.brand} •• {removeTarget.last4}
              </span>{" "}
              will be removed
              {removeTarget.isDefault ? " — it is your default payment method" : ""}. It will no
              longer be available for payments in this workspace. You can add a card again any
              time.
            </>
          ) : null}
        </p>
      </Sheet>
    </>
  );
}
