"use client";

/**
 * /finance (D9 hub): earnings summary (latest 6 periods), statements with
 * generate / finalize / payout actions, and reconciliation status.
 * Payouts are test-mode in this deployment — stated plainly at the top.
 * A 409 kyb_not_verified from payout creation is shown as a plain-language
 * block, never as a generic failure.
 */

import { useEffect, useState } from "react";
import { Badge, Button, TextField } from "@agentstore/ui";
import type { StatusTone } from "@agentstore/ui";
import {
  DevApiError,
  isUnavailableError,
  problemMessage,
  readStoredOrgId,
} from "@/lib/devApi";
import {
  createPayout,
  finalizeStatement,
  formatFinanceDateTime,
  formatMoneyMinor,
  generateStatement,
  getFinanceEarnings,
  getReconciliation,
  listStatements,
  type EarningsPeriod,
  type FinanceStatement,
  type ReconciliationResult,
} from "@/lib/financeApi";
import { EmptyState } from "@/components/EmptyState";

function stateLabel(value: string): string {
  const spaced = value.replace(/[_-]+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function statusTone(status: string): StatusTone {
  const normalized = status.toLowerCase();
  if (normalized === "paid" || normalized === "finalized" || normalized === "finalised") {
    return "success";
  }
  if (normalized === "held" || normalized === "suspended" || normalized === "processing") {
    return "warning";
  }
  if (
    normalized === "failed" ||
    normalized === "rejected" ||
    normalized === "cancelled" ||
    normalized === "canceled"
  ) {
    return "danger";
  }
  return "neutral";
}

function isDraft(statement: FinanceStatement): boolean {
  return statement.status.toLowerCase() === "draft";
}

function isFinalized(statement: FinanceStatement): boolean {
  const normalized = statement.status.toLowerCase();
  return normalized === "finalized" || normalized === "finalised";
}

function breakLabel(item: unknown): string {
  if (typeof item === "string") return item;
  if (item !== null && typeof item === "object") {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
      if (value !== null && value !== undefined && value !== "") {
        parts.push(`${key}: ${String(value)}`);
      }
    }
    return parts.length > 0 ? parts.join(" · ") : "Break (no detail reported)";
  }
  return String(item ?? "Break (no detail reported)");
}

function currentMonth(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  return `${now.getFullYear()}-${month}`;
}

export default function FinancePage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  const [periods, setPeriods] = useState<EarningsPeriod[]>([]);
  const [earningsCurrency, setEarningsCurrency] = useState<string | undefined>(
    undefined,
  );
  const [earningsLoading, setEarningsLoading] = useState(false);
  const [earningsUnavailable, setEarningsUnavailable] = useState<string | null>(
    null,
  );
  const [earningsError, setEarningsError] = useState<string | null>(null);

  const [statements, setStatements] = useState<FinanceStatement[]>([]);
  const [statementsLoading, setStatementsLoading] = useState(false);
  const [statementsUnavailable, setStatementsUnavailable] = useState<
    string | null
  >(null);
  const [statementsError, setStatementsError] = useState<string | null>(null);

  const [reconciliation, setReconciliation] =
    useState<ReconciliationResult | null>(null);
  const [reconLoading, setReconLoading] = useState(false);
  const [reconUnavailable, setReconUnavailable] = useState<string | null>(null);
  const [reconError, setReconError] = useState<string | null>(null);

  const [generatePeriod, setGeneratePeriod] = useState(currentMonth);
  const [generateBusy, setGenerateBusy] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [generateSuccess, setGenerateSuccess] = useState<string | null>(null);

  const [finalizingId, setFinalizingId] = useState<string | null>(null);
  const [finalizeError, setFinalizeError] = useState<string | null>(null);
  const [finalizeSuccess, setFinalizeSuccess] = useState<string | null>(null);

  const [confirmingStatementId, setConfirmingStatementId] = useState<
    string | null
  >(null);
  const [payoutBusyId, setPayoutBusyId] = useState<string | null>(null);
  const [payoutError, setPayoutError] = useState<string | null>(null);
  const [payoutSuccess, setPayoutSuccess] = useState<string | null>(null);

  async function loadEarnings(id: string) {
    setEarningsLoading(true);
    setEarningsUnavailable(null);
    setEarningsError(null);
    try {
      const result = await getFinanceEarnings(id);
      setPeriods(Array.isArray(result.periods) ? result.periods : []);
      setEarningsCurrency(result.currency);
    } catch (error) {
      setPeriods([]);
      if (isUnavailableError(error)) {
        setEarningsUnavailable(
          `${problemMessage(error)} Your earnings could not be loaded.`,
        );
      } else {
        setEarningsError(problemMessage(error));
      }
    } finally {
      setEarningsLoading(false);
    }
  }

  async function loadStatements(id: string) {
    setStatementsLoading(true);
    setStatementsUnavailable(null);
    setStatementsError(null);
    try {
      const result = await listStatements(id);
      setStatements(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setStatements([]);
      if (isUnavailableError(error)) {
        setStatementsUnavailable(
          `${problemMessage(error)} Your statements could not be loaded.`,
        );
      } else {
        setStatementsError(problemMessage(error));
      }
    } finally {
      setStatementsLoading(false);
    }
  }

  async function loadReconciliation(id: string) {
    setReconLoading(true);
    setReconUnavailable(null);
    setReconError(null);
    try {
      setReconciliation(await getReconciliation(id));
    } catch (error) {
      setReconciliation(null);
      if (isUnavailableError(error)) {
        setReconUnavailable(
          `${problemMessage(error)} Reconciliation status could not be loaded.`,
        );
      } else {
        setReconError(problemMessage(error));
      }
    } finally {
      setReconLoading(false);
    }
  }

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void loadEarnings(stored);
      void loadStatements(stored);
      void loadReconciliation(stored);
    }
    // Mount-only org read, mirroring other portal pages.
  }, []);

  async function submitGenerate(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId) return;
    setGenerateError(null);
    setGenerateSuccess(null);
    const period = generatePeriod.trim();
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
      setGenerateError("Choose a month in YYYY-MM form, for example 2026-11.");
      return;
    }
    setGenerateBusy(true);
    try {
      const result = await generateStatement(orgId, period);
      setStatements((previous) => [
        result.statement,
        ...previous.filter((s) => s.id !== result.statement.id),
      ]);
      setGenerateSuccess(
        result.alreadyGenerated
          ? `A statement for ${period} already existed, so the existing statement is shown.`
          : `Statement generated for ${period}.`,
      );
      void loadStatements(orgId);
    } catch (error) {
      setGenerateError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No statement was generated.`
          : problemMessage(error),
      );
    } finally {
      setGenerateBusy(false);
    }
  }

  async function submitFinalize(statement: FinanceStatement) {
    if (!orgId) return;
    setFinalizeError(null);
    setFinalizeSuccess(null);
    setFinalizingId(statement.id);
    try {
      const finalized = await finalizeStatement(orgId, statement.id);
      setStatements((previous) =>
        previous.map((s) => (s.id === finalized.id ? finalized : s)),
      );
      setFinalizeSuccess(
        `Statement for ${finalized.period ?? statement.period} is now finalized and ready for payout.`,
      );
      void loadStatements(orgId);
    } catch (error) {
      setFinalizeError(
        isUnavailableError(error)
          ? `${problemMessage(error)} The statement was not finalized.`
          : problemMessage(error),
      );
    } finally {
      setFinalizingId(null);
    }
  }

  async function submitPayout(statement: FinanceStatement) {
    if (!orgId) return;
    setPayoutError(null);
    setPayoutSuccess(null);
    setPayoutBusyId(statement.id);
    try {
      const payout = await createPayout(orgId, statement.id);
      setConfirmingStatementId(null);
      setPayoutSuccess(
        payout.status
          ? `Payout created in test mode for period ${statement.period} — status: ${stateLabel(payout.status)}. No real money moved.`
          : `Payout created in test mode for period ${statement.period}. No real money moved.`,
      );
      void loadStatements(orgId);
    } catch (error) {
      if (error instanceof DevApiError && error.code === "kyb_not_verified") {
        setPayoutError(
          `Payout blocked: KYB verification is not complete, so this payout was not created. Finish verification first — see the Tax page. Server said: ${problemMessage(error)}`,
        );
      } else {
        setPayoutError(
          isUnavailableError(error)
            ? `${problemMessage(error)} No payout was created.`
            : problemMessage(error),
        );
      }
    } finally {
      setPayoutBusyId(null);
    }
  }

  if (!orgChecked) {
    return (
      <>
        <h1>Finance</h1>
        <p role="status">Loading finance…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Finance"
        description="Select or create an organization first. No organization is stored in this browser yet, so earnings, statements, payouts, and reconciliation cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  const latestPeriods = [...periods]
    .sort((a, b) => b.period.localeCompare(a.period))
    .slice(0, 6);
  const confirmingStatement = confirmingStatementId
    ? (statements.find((s) => s.id === confirmingStatementId) ?? null)
    : null;
  /* Client-side month-format message renders inline on the field;
     server refusals still use the banner in the form. */
  const generatePeriodFieldError = generateError?.startsWith("Choose a month")
    ? generateError
    : undefined;

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Finance</h1>
          <p>
            Earnings by period, monthly statements, payouts, and
            reconciliation for your organization.
          </p>
        </div>
      </div>

      <p className="notice" role="note">
        Payouts are test-mode — no real money moves in this deployment.
      </p>

      <ul className="finance-subnav" aria-label="Finance pages">
        <li>
          <a href="/finance/earnings">Earnings</a>
        </li>
        <li>
          <a href="/finance/payouts">Payouts</a>
        </li>
        <li>
          <a href="/finance/tax">Tax and verification</a>
        </li>
      </ul>

      {/* Earnings summary */}
      <section className="panel" aria-labelledby="finance-earnings-title">
        <h2 id="finance-earnings-title">Earnings — latest periods</h2>
        <p>
          Gross, platform fee, and net amount per period, as reported by the
          service.
        </p>

        {earningsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Finance service not connected yet</p>
            <p>{earningsUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadEarnings(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {earningsError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Earnings could not be loaded</p>
            <p>{earningsError}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadEarnings(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {earningsLoading ? <p role="status">Loading earnings…</p> : null}

        {!earningsLoading && !earningsUnavailable && !earningsError ? (
          latestPeriods.length === 0 ? (
            <p className="field-note">
              No earnings periods yet. Earnings appear here once sales are
              recorded for your organization.
            </p>
          ) : (
            <div className="finance-table-wrap">
              <table className="finance-table finance-table--stack">
                <caption>
                  Latest {latestPeriods.length} earnings{" "}
                  {latestPeriods.length === 1 ? "period" : "periods"}
                  {earningsCurrency ? ` (${earningsCurrency})` : ""}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Period</th>
                    <th scope="col" className="finance-money">
                      Gross amount
                    </th>
                    <th scope="col" className="finance-money">
                      Platform fee
                    </th>
                    <th scope="col" className="finance-money">
                      Net amount
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {latestPeriods.map((row) => (
                    <tr key={row.period}>
                      <td data-label="Period">{row.period}</td>
                      <td data-label="Gross amount" className="finance-money">
                        {formatMoneyMinor(
                          row.grossMinor,
                          row.currency ?? earningsCurrency,
                        )}
                      </td>
                      <td data-label="Platform fee" className="finance-money">
                        {formatMoneyMinor(
                          row.feeMinor,
                          row.currency ?? earningsCurrency,
                        )}
                      </td>
                      <td data-label="Net amount" className="finance-money">
                        {formatMoneyMinor(
                          row.netMinor,
                          row.currency ?? earningsCurrency,
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : null}

        <p>
          <a href="/finance/earnings">View all earnings periods</a>
        </p>
      </section>

      {/* Statements */}
      <section className="panel" aria-labelledby="finance-statements-title">
        <h2 id="finance-statements-title">Statements</h2>
        <p>
          A statement totals one month. Finalize a draft statement to make it
          ready for payout, then request the payout from the finalized row.
        </p>

        {statementsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Finance service not connected yet</p>
            <p>{statementsUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadStatements(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {statementsError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Statements could not be loaded</p>
            <p>{statementsError}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadStatements(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {statementsLoading ? <p role="status">Loading statements…</p> : null}

        {finalizeSuccess ? (
          <p className="notice notice-success" role="status">
            {finalizeSuccess}
          </p>
        ) : null}
        {finalizeError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Statement could not be finalized</p>
            <p>{finalizeError}</p>
          </div>
        ) : null}
        {payoutSuccess ? (
          <p className="notice notice-success" role="status">
            {payoutSuccess}
          </p>
        ) : null}
        {payoutError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Payout could not be created</p>
            <p>{payoutError}</p>
          </div>
        ) : null}

        {!statementsLoading && !statementsUnavailable && !statementsError ? (
          statements.length === 0 ? (
            <p className="field-note">
              No statements yet. Generate a statement for a month below to
              total that period.
            </p>
          ) : (
            <div className="finance-table-wrap">
              <table className="finance-table finance-table--stack">
                <caption>Your statements</caption>
                <thead>
                  <tr>
                    <th scope="col">Period</th>
                    <th scope="col" className="finance-money">
                      Gross amount
                    </th>
                    <th scope="col" className="finance-money">
                      Platform fee
                    </th>
                    <th scope="col" className="finance-money">
                      Net amount
                    </th>
                    <th scope="col">Status</th>
                    <th scope="col">Created</th>
                    <th scope="col">Finalized</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {statements.map((statement) => (
                    <tr key={statement.id}>
                      <td data-label="Period">{statement.period}</td>
                      <td data-label="Gross amount" className="finance-money">
                        {formatMoneyMinor(
                          statement.grossMinor,
                          statement.currency ?? earningsCurrency,
                        )}
                      </td>
                      <td data-label="Platform fee" className="finance-money">
                        {formatMoneyMinor(
                          statement.feeMinor,
                          statement.currency ?? earningsCurrency,
                        )}
                      </td>
                      <td data-label="Net amount" className="finance-money">
                        {formatMoneyMinor(
                          statement.netMinor,
                          statement.currency ?? earningsCurrency,
                        )}
                      </td>
                      <td data-label="Status">
                        <Badge tone={statusTone(statement.status)}>
                          {stateLabel(statement.status)}
                        </Badge>
                      </td>
                      <td data-label="Created">{formatFinanceDateTime(statement.createdAt)}</td>
                      <td data-label="Finalized">{formatFinanceDateTime(statement.finalizedAt)}</td>
                      <td data-label="Actions">
                        {isDraft(statement) ? (
                          <Button
                            type="button"
                            variant="secondary"
                            size="large"
                            loading={finalizingId === statement.id}
                            aria-label={`Finalize statement for ${statement.period}`}
                            onClick={() => void submitFinalize(statement)}
                          >
                            Finalize statement
                          </Button>
                        ) : isFinalized(statement) ? (
                          <Button
                            type="button"
                            size="large"
                            disabled={confirmingStatementId === statement.id}
                            aria-label={`Request payout for statement ${statement.period}`}
                            onClick={() => {
                              setPayoutError(null);
                              setPayoutSuccess(null);
                              setConfirmingStatementId(statement.id);
                            }}
                          >
                            Request payout
                          </Button>
                        ) : (
                          <span className="field-note">No action available</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : null}

        {confirmingStatement ? (
          <div className="finance-inline-confirm" role="group" aria-label="Confirm payout">
            <p>
              Request a test-mode payout for period{" "}
              <strong>{confirmingStatement.period}</strong> (
              {formatMoneyMinor(
                confirmingStatement.netMinor,
                confirmingStatement.currency ?? earningsCurrency,
              )}{" "}
              net)? No real money moves in this deployment.
            </p>
            <div className="release-actions-row">
              <Button
                type="button"
                size="large"
                loading={payoutBusyId === confirmingStatement.id}
                onClick={() => void submitPayout(confirmingStatement)}
              >
                Confirm payout
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="large"
                disabled={payoutBusyId === confirmingStatement.id}
                onClick={() => setConfirmingStatementId(null)}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : null}

        {/* Generate statement */}
        <form className="form-stack" onSubmit={submitGenerate} noValidate>
          <h3>Generate a statement</h3>
          <TextField
            id="finance-generate-period"
            label="Statement month"
            type="month"
            required
            value={generatePeriod}
            hint="The month to total, in YYYY-MM form. Generating the same month twice returns the existing statement."
            error={generatePeriodFieldError}
            onChange={(event) => setGeneratePeriod(event.target.value)}
          />
          {generateError && !generatePeriodFieldError ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">Statement could not be generated</p>
              <p>{generateError}</p>
            </div>
          ) : null}
          {generateSuccess ? (
            <p className="notice notice-success" role="status">
              {generateSuccess}
            </p>
          ) : null}
          <div className="release-actions-row">
            <Button type="submit" size="large" loading={generateBusy}>
              Generate statement
            </Button>
          </div>
        </form>
      </section>

      {/* Reconciliation */}
      <section className="panel" aria-labelledby="finance-recon-title">
        <h2 id="finance-recon-title">Reconciliation</h2>
        <p>
          Whether statement totals balance against recorded earnings, as
          checked by the service.
        </p>

        {reconUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Finance service not connected yet</p>
            <p>{reconUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadReconciliation(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {reconError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Reconciliation could not be loaded</p>
            <p>{reconError}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadReconciliation(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {reconLoading ? (
          <p role="status">Checking reconciliation…</p>
        ) : null}

        {!reconLoading && !reconUnavailable && !reconError && reconciliation ? (
          reconciliation.balanced ? (
            <>
              <p className="notice notice-success" role="status">
                <Badge tone="success">Balanced</Badge>{" "}
                <span>
                  No breaks found
                  {reconciliation.checkedAt
                    ? ` · Checked ${formatFinanceDateTime(reconciliation.checkedAt)}`
                    : ""}
                  .
                </span>
              </p>
            </>
          ) : (
            <>
              <p className="notice" role="alert">
                <Badge tone="danger">
                  Breaks found: {reconciliation.breaks.length}
                </Badge>{" "}
                <span>
                  {reconciliation.breaks.length === 1
                    ? "1 break needs attention"
                    : `${reconciliation.breaks.length} breaks need attention`}
                  {reconciliation.checkedAt
                    ? ` · Checked ${formatFinanceDateTime(reconciliation.checkedAt)}`
                    : ""}
                  .
                </span>
              </p>
              {reconciliation.breaks.length > 0 ? (
                <ul className="finance-note-list">
                  {reconciliation.breaks.map((item, index) => (
                    <li key={index}>{breakLabel(item)}</li>
                  ))}
                </ul>
              ) : null}
            </>
          )
        ) : null}
      </section>
    </>
  );
}
