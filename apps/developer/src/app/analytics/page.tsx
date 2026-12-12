"use client";

/**
 * /analytics (D10): per-agent rollup metrics for your organization's agents.
 *
 * Contract: GET /dev/v1/organizations/:orgId/agents/:slug/analytics and
 * .../analytics/export?format=json (same payload; CSV is available from
 * the API at export?format=csv). Metrics are recomputed on read over a
 * 24h window. When fewer than 10 workspaces ran the agent, the service
 * suppresses values (null) while still reporting sample sizes — this
 * page shows that plainly instead of zeros. Rates/scores travel as
 * basis points (0–10000) and cost totals as integer minor units; both
 * are labelled as such, never silently converted to a currency.
 */

import { useCallback, useEffect, useState } from "react";
import { Button, Select } from "@agentstore/ui";
import {
  DevApiError,
  devApiRequest,
  isUnavailableError,
  listOrgAgents,
  problemMessage,
  readStoredOrgId,
  type OrgAgentSummary,
} from "@/lib/devApi";
import { EmptyState } from "@/components/EmptyState";

interface MetricValue {
  value: number | null;
  sampleSize: number;
}

interface AgentAnalyticsPayload {
  agentSlug: string;
  computedAt?: string;
  window?: { hours?: number; computedAt?: string };
  metrics?: Record<string, MetricValue | undefined>;
  suppressed?: boolean;
  suppressionReason?: string | null;
  suppression?: { suppressed?: boolean; reason?: string | null; threshold?: number };
}

const METRIC_ROWS: Array<{
  key: string;
  label: string;
  format: (value: number) => string;
}> = [
  { key: "runsTotal", label: "Runs total", format: (v) => v.toLocaleString() },
  { key: "runsCompleted", label: "Runs completed", format: (v) => v.toLocaleString() },
  { key: "runsFailed", label: "Runs failed", format: (v) => v.toLocaleString() },
  {
    key: "successRate",
    label: "Success rate",
    format: (v) => `${(v / 100).toFixed(1)}%`,
  },
  {
    key: "costMinorTotal",
    label: "Total cost (minor units)",
    format: (v) => v.toLocaleString(),
  },
  { key: "installations", label: "Installations", format: (v) => v.toLocaleString() },
  {
    key: "evalScore",
    label: "Eval score",
    format: (v) => `${(v / 100).toFixed(1)}%`,
  },
];

function formatDateTime(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function seg(value: string): string {
  return encodeURIComponent(value);
}

export default function AnalyticsPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  const [agents, setAgents] = useState<OrgAgentSummary[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsUnavailable, setAgentsUnavailable] = useState<string | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [selectedSlug, setSelectedSlug] = useState("");

  const [analytics, setAnalytics] = useState<AgentAnalyticsPayload | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [analyticsUnavailable, setAnalyticsUnavailable] = useState<string | null>(null);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);
  const [analyticsErrorCode, setAnalyticsErrorCode] = useState<string | null>(null);

  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const loadAnalytics = useCallback(
    async (id: string, slug: string) => {
      if (!slug) {
        setAnalytics(null);
        return;
      }
      setAnalyticsLoading(true);
      setAnalyticsUnavailable(null);
      setAnalyticsError(null);
      setAnalyticsErrorCode(null);
      setExportError(null);
      try {
        const result = await devApiRequest<AgentAnalyticsPayload>(
          `/dev/v1/organizations/${seg(id)}/agents/${seg(slug)}/analytics`,
        );
        setAnalytics(result);
      } catch (error) {
        setAnalytics(null);
        if (error instanceof DevApiError) setAnalyticsErrorCode(error.code);
        if (isUnavailableError(error)) {
          setAnalyticsUnavailable(
            `${problemMessage(error)} Analytics could not be loaded — this is not a report that there is no data.`,
          );
        } else {
          setAnalyticsError(problemMessage(error));
        }
      } finally {
        setAnalyticsLoading(false);
      }
    },
    [],
  );

  const loadAgents = useCallback(
    async (id: string) => {
      setAgentsLoading(true);
      setAgentsUnavailable(null);
      setAgentsError(null);
      try {
        const result = await listOrgAgents(id);
        const items = Array.isArray(result.items) ? result.items : [];
        setAgents(items);
        const firstSlug = items[0]?.slug ?? "";
        if (firstSlug) {
          setSelectedSlug(firstSlug);
          void loadAnalytics(id, firstSlug);
        }
      } catch (error) {
        setAgents([]);
        if (isUnavailableError(error)) {
          setAgentsUnavailable(
            `${problemMessage(error)} Your agents could not be loaded.`,
          );
        } else {
          setAgentsError(problemMessage(error));
        }
      } finally {
        setAgentsLoading(false);
      }
    },
    [loadAnalytics],
  );

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void loadAgents(stored);
    }
    // Mount-only org read, mirroring /reviews.
  }, [loadAgents]);

  function onSelectAgent(slug: string) {
    setSelectedSlug(slug);
    setAnalytics(null);
    setAnalyticsUnavailable(null);
    setAnalyticsError(null);
    setAnalyticsErrorCode(null);
    setExportError(null);
    if (orgId && slug) {
      void loadAnalytics(orgId, slug);
    }
  }

  async function downloadExport() {
    if (!orgId || !selectedSlug) return;
    setExportBusy(true);
    setExportError(null);
    try {
      const exported = await devApiRequest<unknown>(
        `/dev/v1/organizations/${seg(orgId)}/agents/${seg(selectedSlug)}/analytics/export?format=json`,
      );
      const blob = new Blob([JSON.stringify(exported, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `analytics-${selectedSlug}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (error) {
      setExportError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No export file was downloaded.`
          : problemMessage(error),
      );
    } finally {
      setExportBusy(false);
    }
  }

  if (!orgChecked) {
    return (
      <>
        <h1>Analytics</h1>
        <p role="status">Loading analytics…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Analytics"
        description="Select or create an organization first. No organization is stored in this browser yet, so your agents and their analytics cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  const suppressed =
    analytics?.suppressed === true || analytics?.suppression?.suppressed === true;
  const suppressionReason =
    analytics?.suppressionReason ?? analytics?.suppression?.reason ?? null;
  const computedAt = analytics?.computedAt ?? analytics?.window?.computedAt;
  const windowHours = analytics?.window?.hours;

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Analytics</h1>
          <p>
            How your agents ran in the last 24 hours, recomputed when you
            open this page. Every number is shown with its sample size and
            the date it was computed.
          </p>
        </div>
      </div>

      <section className="panel" aria-labelledby="analytics-agent-title">
        <h2 id="analytics-agent-title">Agent</h2>

        {agentsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Agent service not connected yet</p>
            <p>{agentsUnavailable}</p>
            <Button type="button" variant="secondary" size="large" onClick={() => void loadAgents(orgId)}>
              Try again
            </Button>
          </div>
        ) : null}

        {agentsError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Agents could not be loaded</p>
            <p>{agentsError}</p>
            <Button type="button" variant="secondary" size="large" onClick={() => void loadAgents(orgId)}>
              Try again
            </Button>
          </div>
        ) : null}

        {agentsLoading ? <p role="status">Loading agents…</p> : null}

        {!agentsLoading && !agentsUnavailable && !agentsError && agents.length === 0 ? (
          <>
            <p className="field-note">
              No agents yet. Create an agent first, then come back to see how
              it runs.
            </p>
            <p>
              <a className="button button-primary" href="/agents/new">New agent</a>
            </p>
          </>
        ) : null}

        {agents.length > 0 ? (
          <div className="form-stack">
            <Select
              id="analytics-agent"
              label="Agent"
              required
              value={selectedSlug}
              disabled={agentsLoading}
              onChange={(event) => onSelectAgent(event.target.value)}
            >
              <option value="">Select an agent</option>
              {agents.map((agent) => (
                <option key={agent.slug} value={agent.slug}>
                  {agent.name} ({agent.slug})
                </option>
              ))}
            </Select>
          </div>
        ) : null}
      </section>

      <section className="panel" aria-labelledby="analytics-metrics-title">
        <h2 id="analytics-metrics-title">
          {selectedSlug ? <>Analytics for <code>{selectedSlug}</code></> : "Analytics"}
        </h2>
        <p>
          {computedAt
            ? `Computed ${formatDateTime(computedAt)}${typeof windowHours === "number" ? ` · Last ${windowHours} hours` : ""}.`
            : "Runs, installs, and eval score over the service's current window."}
        </p>

        {analyticsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Analytics service not connected yet</p>
            <p>{analyticsUnavailable}</p>
            <Button type="button" variant="secondary" size="large" onClick={() => void loadAnalytics(orgId, selectedSlug)}>
              Try again
            </Button>
          </div>
        ) : null}

        {analyticsError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Analytics could not be loaded</p>
            <p>{analyticsError}</p>
            {analyticsErrorCode ? (
              <p className="field-note">Server code: <code>{analyticsErrorCode}</code>.</p>
            ) : null}
            <Button type="button" variant="secondary" size="large" onClick={() => void loadAnalytics(orgId, selectedSlug)}>
              Try again
            </Button>
          </div>
        ) : null}

        {analyticsLoading ? <p role="status">Loading analytics…</p> : null}

        {!selectedSlug && !agentsLoading ? (
          <p className="field-note">Select an agent above to see its analytics.</p>
        ) : null}

        {suppressed ? (
          <p className="notice" role="status">
            Values are hidden{suppressionReason ? `: ${suppressionReason}` : ""}.
            Too few workspaces ran this agent in the window to show numbers;
            sample sizes below still show how much data there is.
          </p>
        ) : null}

        {analytics && selectedSlug ? (
          <div className="finance-table-wrap">
            <table className="finance-table finance-table--stack">
              <caption>
                Metrics for {selectedSlug}
                {computedAt ? ` · computed ${formatDateTime(computedAt)}` : ""}
              </caption>
              <thead>
                <tr>
                  <th scope="col">Metric</th>
                  <th scope="col" className="finance-money">Value</th>
                  <th scope="col" className="finance-money">Sample size</th>
                </tr>
              </thead>
              <tbody>
                {METRIC_ROWS.map((row) => {
                  const metric = analytics.metrics?.[row.key];
                  const value = metric?.value ?? null;
                  return (
                    <tr key={row.key}>
                      <td data-label="Metric">{row.label}</td>
                      <td data-label="Value" className="finance-money">
                        {value === null
                          ? suppressed
                            ? "Hidden — too few workspaces"
                            : "Not reported"
                          : row.format(value)}
                      </td>
                      <td data-label="Sample size" className="finance-money">
                        {typeof metric?.sampleSize === "number"
                          ? metric.sampleSize.toLocaleString()
                          : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}

        {exportError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Export could not be downloaded</p>
            <p>{exportError}</p>
          </div>
        ) : null}

        <div className="release-actions-row">
          <Button
            type="button"
            variant="secondary"
            size="large"
            loading={analyticsLoading}
            disabled={!selectedSlug || analyticsLoading}
            onClick={() => void loadAnalytics(orgId, selectedSlug)}
          >
            Refresh analytics
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="large"
            loading={exportBusy}
            disabled={!selectedSlug || exportBusy}
            onClick={() => void downloadExport()}
          >
            Download JSON export
          </Button>
          {!selectedSlug ? (
            <span className="field-note">Select an agent above first.</span>
          ) : null}
        </div>
        <p className="field-note">
          Percentages are converted from the service&apos;s basis-point values
          (for example 9,800 basis points shows as 98.0%). Total cost stays in
          minor units because no currency is reported with it.
        </p>
        <p className="field-note">
          The JSON export is the same metrics payload the service returns at{" "}
          <code>…/agents/{selectedSlug || ":slug"}/analytics/export?format=json</code>{" "}
          (CSV is the same endpoint with <code>format=csv</code>). It is
          recomputed when downloaded, so its computed-at time can be a few
          seconds newer than the table above.
        </p>
      </section>
    </>
  );
}
