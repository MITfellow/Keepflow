"use client";

/**
 * /finance/earnings (D9): per-period earnings table, plus a per-agent
 * breakdown when the earnings payload includes an agents array (tolerant:
 * the section is simply absent when the service does not send one).
 */

import { useEffect, useState } from "react";
import { Button } from "@agentstore/ui";
import { isUnavailableError, problemMessage, readStoredOrgId } from "@/lib/devApi";
import {
  formatMoneyMinor,
  getFinanceEarnings,
  type AgentEarnings,
  type EarningsPeriod,
} from "@/lib/financeApi";
import { EmptyState } from "@/components/EmptyState";

function agentLabel(agent: AgentEarnings): string {
  return agent.slug ?? agent.agentSlug ?? agent.name ?? agent.id ?? "Unknown agent";
}

export default function EarningsPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  const [periods, setPeriods] = useState<EarningsPeriod[]>([]);
  const [agents, setAgents] = useState<AgentEarnings[] | null>(null);
  const [currency, setCurrency] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  async function loadEarnings(id: string) {
    setLoading(true);
    setUnavailable(null);
    setLoadError(null);
    try {
      const result = await getFinanceEarnings(id);
      setPeriods(Array.isArray(result.periods) ? result.periods : []);
      setAgents(result.agents ?? null);
      setCurrency(result.currency);
    } catch (error) {
      setPeriods([]);
      setAgents(null);
      if (isUnavailableError(error)) {
        setUnavailable(
          `${problemMessage(error)} Your earnings could not be loaded.`,
        );
      } else {
        setLoadError(problemMessage(error));
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void loadEarnings(stored);
    }
    // Mount-only org read, mirroring other portal pages.
  }, []);

  if (!orgChecked) {
    return (
      <>
        <h1>Earnings</h1>
        <p role="status">Loading earnings…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Earnings"
        description="Select or create an organization first. No organization is stored in this browser yet, so earnings cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  const sortedPeriods = [...periods].sort((a, b) =>
    b.period.localeCompare(a.period),
  );

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Earnings</h1>
          <p>
            Gross, platform fee, and net amount for each period, as reported
            by the service. Totals are shown newest first.
          </p>
        </div>
        <p>
          <a href="/finance">Back to finance</a>
        </p>
      </div>

      {unavailable ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Finance service not connected yet</p>
          <p>{unavailable}</p>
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

      {loadError ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Earnings could not be loaded</p>
          <p>{loadError}</p>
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

      {loading ? <p role="status">Loading earnings…</p> : null}

      {!loading && !unavailable && !loadError ? (
        <>
          <section className="panel" aria-labelledby="earnings-periods-title">
            <h2 id="earnings-periods-title">Earnings by period</h2>
            {sortedPeriods.length === 0 ? (
              <p className="field-note">
                No earnings periods yet. Earnings appear here once sales are
                recorded for your organization.
              </p>
            ) : (
              <div className="finance-table-wrap">
                <table className="finance-table finance-table--stack">
                  <caption>
                    Earnings by period
                    {currency ? ` (${currency})` : ""}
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
                    {sortedPeriods.map((row) => (
                      <tr key={row.period}>
                        <td data-label="Period">{row.period}</td>
                        <td data-label="Gross amount" className="finance-money">
                          {formatMoneyMinor(
                            row.grossMinor,
                            row.currency ?? currency,
                          )}
                        </td>
                        <td data-label="Platform fee" className="finance-money">
                          {formatMoneyMinor(
                            row.feeMinor,
                            row.currency ?? currency,
                          )}
                        </td>
                        <td data-label="Net amount" className="finance-money">
                          {formatMoneyMinor(
                            row.netMinor,
                            row.currency ?? currency,
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {agents && agents.length > 0 ? (
            <section className="panel" aria-labelledby="earnings-agents-title">
              <h2 id="earnings-agents-title">Earnings by agent</h2>
              <p>Per-agent breakdown reported by the service.</p>
              <div className="finance-table-wrap">
                <table className="finance-table finance-table--stack">
                  <caption>Per-agent earnings breakdown</caption>
                  <thead>
                    <tr>
                      <th scope="col">Agent</th>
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
                    {agents.map((agent, index) => (
                      <tr key={`${agentLabel(agent)}-${agent.period ?? index}`}>
                        <td data-label="Agent">{agentLabel(agent)}</td>
                        <td data-label="Period">{agent.period ?? "—"}</td>
                        <td data-label="Gross amount" className="finance-money">
                          {formatMoneyMinor(
                            agent.grossMinor,
                            agent.currency ?? currency,
                          )}
                        </td>
                        <td data-label="Platform fee" className="finance-money">
                          {formatMoneyMinor(
                            agent.feeMinor,
                            agent.currency ?? currency,
                          )}
                        </td>
                        <td data-label="Net amount" className="finance-money">
                          {formatMoneyMinor(
                            agent.netMinor,
                            agent.currency ?? currency,
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </>
  );
}
