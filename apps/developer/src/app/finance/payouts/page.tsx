"use client";

/**
 * /finance/payouts (D9): payout history (test-mode), plus holds — amounts
 * held back from payout, with create/release actions. Hold create/release
 * are owner/admin operations; server refusals are shown verbatim.
 */

import { useEffect, useState } from "react";
import { Badge, Button, TextArea, TextField } from "@agentstore/ui";
import type { StatusTone } from "@agentstore/ui";
import { isUnavailableError, problemMessage, readStoredOrgId } from "@/lib/devApi";
import {
  createHold,
  formatFinanceDateTime,
  formatMoneyMinor,
  listHolds,
  listPayouts,
  releaseHold,
  type FinanceHold,
  type FinancePayout,
} from "@/lib/financeApi";
import { EmptyState } from "@/components/EmptyState";

function stateLabel(value: string): string {
  const spaced = value.replace(/[_-]+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function statusTone(status: string): StatusTone {
  const normalized = status.toLowerCase();
  if (normalized === "paid" || normalized === "completed" || normalized === "released") {
    return "success";
  }
  if (
    normalized === "held" ||
    normalized === "pending" ||
    normalized === "processing" ||
    normalized === "scheduled"
  ) {
    return "warning";
  }
  if (normalized === "failed" || normalized === "rejected" || normalized === "cancelled") {
    return "danger";
  }
  return "neutral";
}

function isReleased(hold: FinanceHold): boolean {
  return (
    (hold.status ?? "").toLowerCase() === "released" ||
    Boolean(hold.releasedAt) ||
    hold.active === false
  );
}

export default function PayoutsPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  const [payouts, setPayouts] = useState<FinancePayout[]>([]);
  const [payoutsLoading, setPayoutsLoading] = useState(false);
  const [payoutsUnavailable, setPayoutsUnavailable] = useState<string | null>(
    null,
  );
  const [payoutsError, setPayoutsError] = useState<string | null>(null);

  const [holds, setHolds] = useState<FinanceHold[]>([]);
  const [holdsLoading, setHoldsLoading] = useState(false);
  const [holdsUnavailable, setHoldsUnavailable] = useState<string | null>(null);
  const [holdsError, setHoldsError] = useState<string | null>(null);

  const [holdAmount, setHoldAmount] = useState("");
  const [holdReason, setHoldReason] = useState("");
  const [holdCreateBusy, setHoldCreateBusy] = useState(false);
  const [holdCreateError, setHoldCreateError] = useState<string | null>(null);
  const [holdCreateSuccess, setHoldCreateSuccess] = useState<string | null>(
    null,
  );

  const [releasingId, setReleasingId] = useState<string | null>(null);
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const [releaseSuccess, setReleaseSuccess] = useState<string | null>(null);

  async function loadPayouts(id: string) {
    setPayoutsLoading(true);
    setPayoutsUnavailable(null);
    setPayoutsError(null);
    try {
      const result = await listPayouts(id);
      setPayouts(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setPayouts([]);
      if (isUnavailableError(error)) {
        setPayoutsUnavailable(
          `${problemMessage(error)} Your payouts could not be loaded.`,
        );
      } else {
        setPayoutsError(problemMessage(error));
      }
    } finally {
      setPayoutsLoading(false);
    }
  }

  async function loadHolds(id: string) {
    setHoldsLoading(true);
    setHoldsUnavailable(null);
    setHoldsError(null);
    try {
      const result = await listHolds(id);
      setHolds(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setHolds([]);
      if (isUnavailableError(error)) {
        setHoldsUnavailable(
          `${problemMessage(error)} Holds could not be loaded.`,
        );
      } else {
        setHoldsError(problemMessage(error));
      }
    } finally {
      setHoldsLoading(false);
    }
  }

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void loadPayouts(stored);
      void loadHolds(stored);
    }
    // Mount-only org read, mirroring other portal pages.
  }, []);

  async function submitCreateHold(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId) return;
    setHoldCreateError(null);
    setHoldCreateSuccess(null);

    const amountText = holdAmount.trim();
    const major = Number(amountText);
    if (!amountText || !Number.isFinite(major) || major <= 0) {
      setHoldCreateError(
        "Enter a hold amount greater than zero, for example 25.00.",
      );
      return;
    }
    const reason = holdReason.trim();
    if (!reason) {
      setHoldCreateError("Give a reason for this hold.");
      return;
    }

    setHoldCreateBusy(true);
    try {
      const hold = await createHold(orgId, Math.round(major * 100), reason);
      setHolds((previous) => [
        hold,
        ...previous.filter((h) => h.id !== hold.id),
      ]);
      setHoldAmount("");
      setHoldReason("");
      setHoldCreateSuccess("Hold created.");
      // The service has no holds-list route yet: keep the server-confirmed
      // hold in session state instead of reloading it away.
      setHoldsUnavailable(null);
      setHoldsError(null);
    } catch (error) {
      setHoldCreateError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No hold was created.`
          : problemMessage(error),
      );
    } finally {
      setHoldCreateBusy(false);
    }
  }

  async function submitRelease(hold: FinanceHold) {
    if (!orgId) return;
    setReleaseError(null);
    setReleaseSuccess(null);
    setReleasingId(hold.id);
    try {
      await releaseHold(orgId, hold.id);
      setHolds((previous) =>
        previous.map((h) =>
          h.id === hold.id ? { ...h, status: "released" } : h,
        ),
      );
      setReleaseSuccess(
        `Hold released (${formatMoneyMinor(hold.amountMinor, hold.currency)}${hold.reason ? ` — ${hold.reason}` : ""}).`,
      );
      setHoldsUnavailable(null);
      setHoldsError(null);
    } catch (error) {
      setReleaseError(
        isUnavailableError(error)
          ? `${problemMessage(error)} The hold was not released.`
          : problemMessage(error),
      );
    } finally {
      setReleasingId(null);
    }
  }

  if (!orgChecked) {
    return (
      <>
        <h1>Payouts</h1>
        <p role="status">Loading payouts…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Payouts"
        description="Select or create an organization first. No organization is stored in this browser yet, so payouts and holds cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  /* Client-side amount/reason messages render inline on their fields
     (input preserved); server refusals still use the form banner. */
  const holdAmountFieldError = holdCreateError?.startsWith("Enter a hold amount")
    ? holdCreateError
    : undefined;
  const holdReasonFieldError = holdCreateError?.startsWith("Give a reason")
    ? holdCreateError
    : undefined;

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Payouts</h1>
          <p>
            Payout history and amounts held back from payout for your
            organization.
          </p>
        </div>
        <p>
          <a href="/finance">Back to finance</a>
        </p>
      </div>

      <p className="notice" role="note">
        Payouts are test-mode — no real money moves in this deployment.
      </p>

      {/* Payouts */}
      <section className="panel" aria-labelledby="payouts-title">
        <h2 id="payouts-title">Payouts</h2>
        <p>
          Each payout pays one finalized statement. Providers are test-mode in
          this deployment.
        </p>

        {payoutsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Finance service not connected yet</p>
            <p>{payoutsUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadPayouts(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {payoutsError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Payouts could not be loaded</p>
            <p>{payoutsError}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadPayouts(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {payoutsLoading ? <p role="status">Loading payouts…</p> : null}

        {!payoutsLoading && !payoutsUnavailable && !payoutsError ? (
          payouts.length === 0 ? (
            <p className="field-note">
              No payouts yet. Request a payout from a finalized statement on
              the Finance page.
            </p>
          ) : (
            <div className="finance-table-wrap">
              <table className="finance-table finance-table--stack">
                <caption>Your payouts</caption>
                <thead>
                  <tr>
                    <th scope="col" className="finance-money">
                      Amount
                    </th>
                    <th scope="col">Provider</th>
                    <th scope="col">Status</th>
                    <th scope="col">Statement</th>
                    <th scope="col">Provider reference</th>
                    <th scope="col">Created</th>
                    <th scope="col">Paid</th>
                  </tr>
                </thead>
                <tbody>
                  {payouts.map((payout) => (
                    <tr key={payout.id}>
                      <td data-label="Amount" className="finance-money">
                        {formatMoneyMinor(payout.amountMinor, payout.currency)}
                      </td>
                      <td data-label="Provider">
                        <span className="finance-badge-row">
                          <Badge tone="warning">Test mode</Badge>
                          {payout.providerLabel ?? payout.provider ? (
                            <span>{payout.providerLabel ?? payout.provider}</span>
                          ) : null}
                        </span>
                      </td>
                      <td data-label="Status">
                        <Badge tone={statusTone(payout.status)}>
                          {stateLabel(payout.status)}
                        </Badge>
                      </td>
                      <td data-label="Statement">
                        {payout.statementId ? (
                          <code className="ui-truncate" title={payout.statementId}>{payout.statementId}</code>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td data-label="Provider reference">{payout.providerRef ?? "—"}</td>
                      <td data-label="Created">{formatFinanceDateTime(payout.createdAt)}</td>
                      <td data-label="Paid">{formatFinanceDateTime(payout.paidAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : null}

        <p>
          <a href="/finance">Request a payout from a finalized statement</a>
        </p>
      </section>

      {/* Holds */}
      <section className="panel" aria-labelledby="holds-title">
        <h2 id="holds-title">Holds</h2>
        <p>
          Amounts held back from payout. Creating and releasing holds needs an
          owner or admin role; refusals from the service are shown exactly as
          reported.
        </p>

        {holdsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Finance service not connected yet</p>
            <p>{holdsUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadHolds(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {holdsError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Holds could not be loaded</p>
            <p>{holdsError}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadHolds(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {holdsLoading ? <p role="status">Loading holds…</p> : null}

        {releaseSuccess ? (
          <p className="notice notice-success" role="status">
            {releaseSuccess}
          </p>
        ) : null}
        {releaseError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Hold could not be released</p>
            <p>{releaseError}</p>
          </div>
        ) : null}

        {!holdsLoading && (holds.length > 0 || (!holdsUnavailable && !holdsError)) ? (
          holds.length === 0 ? (
            <p className="field-note">
              No holds yet. Create one below if you need to hold back part of
              a payout.
            </p>
          ) : (
            <ul className="finance-hold-list">
              {holds.map((hold) => (
                <li key={hold.id} className="finance-hold-row">
                  <div className="finance-hold-main">
                    <span className="finance-badge-row">
                      <strong>
                        {formatMoneyMinor(hold.amountMinor, hold.currency)}
                      </strong>
                      <Badge
                        tone={statusTone(
                          hold.status ?? (isReleased(hold) ? "released" : "held"),
                        )}
                      >
                        {hold.status
                          ? stateLabel(hold.status)
                          : isReleased(hold)
                            ? "Released"
                            : "Held"}
                      </Badge>
                    </span>
                    {hold.reason ? <div>{hold.reason}</div> : null}
                    <div className="finance-meta">
                      Created {formatFinanceDateTime(hold.createdAt)}
                      {hold.releasedAt
                        ? ` · Released ${formatFinanceDateTime(hold.releasedAt)}`
                        : ""}
                    </div>
                  </div>
                  {!isReleased(hold) ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="large"
                      loading={releasingId === hold.id}
                      aria-label={`Release hold of ${formatMoneyMinor(hold.amountMinor, hold.currency)}`}
                      onClick={() => void submitRelease(hold)}
                    >
                      Release hold
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )
        ) : null}

        {/* Create hold */}
        <form className="form-stack" onSubmit={submitCreateHold} noValidate>
          <h3>Create a hold</h3>
          <TextField
            id="finance-hold-amount"
            label="Hold amount"
            type="number"
            inputMode="decimal"
            min="0.01"
            step="0.01"
            required
            value={holdAmount}
            hint="Amount in major currency units, for example 25.00. It is sent to the service in minor units."
            error={holdAmountFieldError}
            onChange={(event) => setHoldAmount(event.target.value)}
          />
          <TextArea
            id="finance-hold-reason"
            label="Reason"
            required
            rows={3}
            value={holdReason}
            hint="Why this amount is being held back."
            error={holdReasonFieldError}
            onChange={(event) => setHoldReason(event.target.value)}
          />
          {holdCreateError && !holdAmountFieldError && !holdReasonFieldError ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">Hold could not be created</p>
              <p>{holdCreateError}</p>
            </div>
          ) : null}
          {holdCreateSuccess ? (
            <p className="notice notice-success" role="status">
              {holdCreateSuccess}
            </p>
          ) : null}
          <div className="release-actions-row">
            <Button type="submit" size="large" loading={holdCreateBusy}>
              Create hold
            </Button>
          </div>
        </form>
      </section>
    </>
  );
}
