"use client";

/**
 * Reports triage (D6, wired in D11). Lists GET /dev/v1/review/reports via
 * listReviewReports and saves status via patchReportStatusWithAssertion
 * (PATCH /dev/v1/review/reports/:reportId with a fresh WebAuthn
 * assertion — D13 follow-up step-up; a cancelled hardware prompt keeps
 * the save panel visible with a retry message). Rows show the review
 * due date and an Overdue badge once the deadline passes. If a
 * deployment has not connected the endpoint (404), that is shown
 * honestly as "not connected in this deployment", never as an empty
 * list; a 404 on save is reported instead of faked.
 */

import { useCallback, useEffect, useState } from "react";
import {
  HardwareKeyError,
  ReviewApiError,
  hardwareKeyPromptMessage,
  isUnavailableError,
  listReviewReports,
  patchReportStatusWithAssertion,
  problemMessage,
  type ReportItem,
} from "@/lib/reviewApi";

const STATUSES = ["open", "triaged", "resolved", "dismissed"] as const;

const STATUS_LABELS: Record<(typeof STATUSES)[number], string> = {
  open: "Open",
  triaged: "Triaged",
  resolved: "Resolved",
  dismissed: "Dismissed",
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Due-cell content: server-computed overdue wins; date is always shown. */
function reportDueInfo(
  report: ReportItem,
  now: number,
): { label: string; overdue: boolean } {
  if (!report.dueAt) return { label: "—", overdue: false };
  const due = new Date(report.dueAt);
  if (Number.isNaN(due.getTime())) return { label: "—", overdue: false };
  const dateLabel = due.toLocaleDateString();
  const status = report.status ?? "open";
  const stillOpen = status === "open" || status === "triaged";
  const overdue =
    report.overdue ?? (stillOpen && due.getTime() < now);
  if (overdue) return { label: `Was due ${dateLabel}`, overdue: true };
  if (!stillOpen) return { label: dateLabel, overdue: false };
  const days = Math.max(0, Math.ceil((due.getTime() - now) / DAY_MS));
  return { label: `${dateLabel} · Due in ${days}d`, overdue: false };
}

export default function ReportsPage() {
  const [items, setItems] = useState<ReportItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [notConnected, setNotConnected] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draftStatuses, setDraftStatuses] = useState<Record<string, string>>(
    {},
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setNotConnected(false);
    setUnavailable(null);
    setError(null);
    try {
      const result = await listReviewReports();
      setItems(result.items);
    } catch (caught) {
      setItems([]);
      if (
        caught instanceof ReviewApiError &&
        caught.status === 404
      ) {
        setNotConnected(true);
      } else if (isUnavailableError(caught)) {
        setUnavailable(
          `${problemMessage(caught)} Reports could not be loaded; this is not an empty list.`,
        );
      } else {
        setError(problemMessage(caught));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleSave(report: ReportItem) {
    const status = draftStatuses[report.id] ?? report.status ?? "open";
    setBusyId(report.id);
    setSaveMessage(null);
    setSaveError(null);
    try {
      // Hardware step-up first (challenge + key prompt inside the
      // helper), then the PATCH with the assertion. A cancelled
      // prompt throws before anything is sent.
      const updated = await patchReportStatusWithAssertion(report.id, status);
      setItems((previous) =>
        previous.map((item) =>
          item.id === report.id
            ? {
                ...item,
                status: updated.status ?? status,
                dueAt: updated.dueAt ?? item.dueAt,
                overdue: updated.overdue ?? item.overdue,
              }
            : item,
        ),
      );
      setSaveMessage(`Report ${report.id} set to ${status}.`);
    } catch (caught) {
      // Mirror the sign-in explainer: a cancelled/timed-out hardware
      // prompt keeps this panel visible with a plain retry message;
      // server refusals (e.g. hardware_key_invalid) stay verbatim.
      const promptMessage = hardwareKeyPromptMessage(caught);
      if (promptMessage) {
        setSaveError(`${promptMessage} The report status was not changed.`);
      } else if (caught instanceof ReviewApiError && caught.status === 404) {
        setSaveError(
          "Reports triage updates are not connected in this deployment (the service returned 404). Nothing was changed.",
        );
      } else if (caught instanceof HardwareKeyError) {
        setSaveError(`${caught.message} The report status was not changed.`);
      } else {
        setSaveError(
          `${problemMessage(caught)} The report status was not changed.`,
        );
      }
    } finally {
      setBusyId(null);
    }
  }

  const now = Date.now();
  const openCount = items.filter((item) => {
    const status = item.status ?? "open";
    return status === "open" || status === "triaged";
  }).length;
  const overdueCount = items.filter(
    (item) => reportDueInfo(item, now).overdue,
  ).length;

  return (
    <div className="page page-wide" aria-busy={loading}>
      <h1>Reports</h1>
      <p className="page-intro">
        Consumer reports waiting for triage, oldest due dates first in the
        Due column. Reporter identity is not shown on this page. Saving a
        status first prompts for your hardware key; cancellations and
        service refusals are reported plainly and nothing changes.
      </p>
      <p role="status" aria-live="polite">
        {loading ? "Loading reports…" : ""}
      </p>

      {loading ? (
        <section className="panel" aria-labelledby="reports-loading-heading">
          <h2 id="reports-loading-heading">Loading reports</h2>
          <p className="hint">
            Nothing is listed until the service responds. A failed load is
            reported as such — never as an empty list.
          </p>
        </section>
      ) : null}

      {notConnected ? (
        <section className="panel" aria-labelledby="reports-404-heading">
          <h2 id="reports-404-heading">
            Reports triage is not connected in this deployment
          </h2>
          <p>
            The review service returned 404 for the reports endpoint. No
            reports are listed because the backend has not connected this
            area yet — this is not a report that the queue is empty.
          </p>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void load()}
          >
            Try again
          </button>
        </section>
      ) : null}

      {unavailable ? (
        <section className="panel" aria-labelledby="reports-unavailable-heading">
          <h2 id="reports-unavailable-heading">Review service not connected</h2>
          <p>{unavailable}</p>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void load()}
          >
            Try again
          </button>
        </section>
      ) : null}

      {error ? (
        <div className="alert" role="alert">
          <p>{error}</p>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void load()}
          >
            Try again
          </button>
        </div>
      ) : null}

      {!loading && !notConnected && !unavailable && !error ? (
        items.length === 0 ? (
          <section className="panel" aria-labelledby="reports-empty-heading">
            <h2 id="reports-empty-heading">No reports waiting</h2>
            <p>
              The reports list loaded successfully and no consumer reports
              are waiting for triage.
            </p>
            <p>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void load()}
              >
                Refresh reports
              </button>
            </p>
          </section>
        ) : (
          <>
            {saveError ? (
              <div className="alert" role="alert">
                <p>{saveError}</p>
              </div>
            ) : null}
            {saveMessage ? <p role="status">{saveMessage}</p> : null}
            <ul className="summary-strip" aria-label="Reports summary">
              <li>
                <span className="badge">{openCount} still open</span>
              </li>
              {overdueCount > 0 ? (
                <li>
                  <span className="badge badge-danger">
                    {overdueCount} overdue
                  </span>
                </li>
              ) : null}
            </ul>
            <table className="queue-table">
              <caption>Consumer reports awaiting triage</caption>
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Reason</th>
                  <th scope="col">Details</th>
                  <th scope="col">Status</th>
                  <th scope="col">Reported</th>
                  <th scope="col">Due</th>
                  <th scope="col">Save</th>
                </tr>
              </thead>
              <tbody>
                {items.map((report) => {
                  const current = report.status ?? "open";
                  const draft = draftStatuses[report.id] ?? current;
                  const due = reportDueInfo(report, Date.now());
                  return (
                    <tr key={report.id} className={due.overdue ? "is-overdue" : undefined}>
                      <td data-label="Agent">{report.agentSlug ?? report.slug ?? "—"}</td>
                      <td data-label="Reason">{report.reason ?? "—"}</td>
                      <td data-label="Details">{report.details ?? "—"}</td>
                      <td className="cell-field">
                        <label htmlFor={`report-status-${report.id}`}>
                          Status for report {report.id}
                        </label>{" "}
                        <select
                          id={`report-status-${report.id}`}
                          className="select"
                          value={draft}
                          onChange={(event) =>
                            setDraftStatuses((previous) => ({
                              ...previous,
                              [report.id]: event.target.value,
                            }))
                          }
                        >
                          {STATUSES.map((status) => (
                            <option key={status} value={status}>
                              {STATUS_LABELS[status]}
                            </option>
                          ))}
                        </select>
                        {draft !== current ? (
                          <p className="hint">Unsaved change</p>
                        ) : null}
                      </td>
                      <td data-label="Reported">
                        {report.createdAt
                          ? new Date(report.createdAt).toLocaleString()
                          : "—"}
                      </td>
                      <td data-label="Due">
                        {due.label}{" "}
                        {due.overdue ? (
                          <span className="badge badge-danger">Overdue</span>
                        ) : null}
                      </td>
                      <td className="cell-action">
                        <button
                          type="button"
                          className="btn btn-secondary"
                          aria-label={`Save status for report on ${report.agentSlug ?? report.slug ?? "this agent"}`}
                          disabled={busyId === report.id}
                          onClick={() => void handleSave(report)}
                        >
                          {busyId === report.id ? "Saving…" : "Save status"}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </>
        )
      ) : null}
    </div>
  );
}
