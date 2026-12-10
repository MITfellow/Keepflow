"use client";

/**
 * Reports triage (D6, wired in D11). Lists GET /dev/v1/review/reports via
 * listReviewReports and saves status via setReviewReportStatus
 * (PATCH /dev/v1/review/reports/:reportId). If a deployment has not
 * connected the endpoint (404), that is shown honestly as "not connected
 * in this deployment", never as an empty list; a 404 on save is reported
 * instead of faked.
 */

import { useCallback, useEffect, useState } from "react";
import {
  ReviewApiError,
  isUnavailableError,
  listReviewReports,
  problemMessage,
  setReviewReportStatus,
  type ReportItem,
} from "@/lib/reviewApi";

const STATUSES = ["open", "triaged", "resolved", "dismissed"] as const;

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
      await setReviewReportStatus(report.id, status);
      setItems((previous) =>
        previous.map((item) =>
          item.id === report.id ? { ...item, status } : item,
        ),
      );
      setSaveMessage(`Report ${report.id} set to ${status}.`);
    } catch (caught) {
      if (caught instanceof ReviewApiError && caught.status === 404) {
        setSaveError(
          "Reports triage updates are not connected in this deployment (the service returned 404). Nothing was changed.",
        );
      } else {
        setSaveError(
          `${problemMessage(caught)} The report status was not changed.`,
        );
      }
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="page page-wide">
      <h1>Reports</h1>
      <p role="status" aria-live="polite">
        {loading ? "Loading reports…" : ""}
      </p>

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
          </section>
        ) : (
          <>
            {saveError ? (
              <div className="alert" role="alert">
                <p>{saveError}</p>
              </div>
            ) : null}
            {saveMessage ? <p role="status">{saveMessage}</p> : null}
            <table className="queue-table">
              <caption>Consumer reports awaiting triage</caption>
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Reason</th>
                  <th scope="col">Details</th>
                  <th scope="col">Status</th>
                  <th scope="col">Reported</th>
                  <th scope="col">Save</th>
                </tr>
              </thead>
              <tbody>
                {items.map((report) => {
                  const current = report.status ?? "open";
                  const draft = draftStatuses[report.id] ?? current;
                  return (
                    <tr key={report.id}>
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
                              {status}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td data-label="Reported">
                        {report.createdAt
                          ? new Date(report.createdAt).toLocaleString()
                          : "—"}
                      </td>
                      <td className="cell-action">
                        <button
                          type="button"
                          className="btn btn-secondary"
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
