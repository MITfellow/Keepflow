"use client";

/**
 * Strikes (D6, senior). Issues a strike with a hardware step-up. The
 * reviewer strike list endpoint is not promised by the fixed contract, so
 * this page tries GET /dev/v1/review/strikes opportunistically and, on
 * 404, says honestly that issued strikes appear in the appeals queue
 * instead of inventing a list.
 */

import { useCallback, useEffect, useState } from "react";
import {
  HardwareKeyError,
  createStrike,
  isUnavailableError,
  listReviewStrikes,
  problemMessage,
  startHardwareStepUp,
  type StrikeRecord,
} from "@/lib/reviewApi";

export default function StrikesPage() {
  const [orgId, setOrgId] = useState("");
  const [agentSlug, setAgentSlug] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [issueError, setIssueError] = useState<string | null>(null);

  const [strikes, setStrikes] = useState<StrikeRecord[]>([]);
  const [listState, setListState] = useState<
    "loading" | "ok" | "unavailable" | "error"
  >("loading");
  const [listMessage, setListMessage] = useState<string | null>(null);

  const loadStrikes = useCallback(async () => {
    setListState("loading");
    try {
      const result = await listReviewStrikes();
      setStrikes(result.items);
      setListState("ok");
      setListMessage(null);
    } catch (caught) {
      setStrikes([]);
      if (isUnavailableError(caught)) {
        setListState("unavailable");
        setListMessage(problemMessage(caught));
      } else {
        setListState("error");
        setListMessage(problemMessage(caught));
      }
    }
  }, []);

  useEffect(() => {
    void loadStrikes();
  }, [loadStrikes]);

  async function handleIssue() {
    const org = orgId.trim();
    const text = reason.trim();
    if (!org || !text) {
      setIssueError("Organization ID and a reason are required.");
      return;
    }
    setBusy(true);
    setResult(null);
    setIssueError(null);
    try {
      const assertion = await startHardwareStepUp();
      const created = await createStrike(org, {
        reason: text,
        agentSlug: agentSlug.trim() || undefined,
        assertion,
      });
      setResult(
        `Strike issued (id ${created.id}). It appears in the appeals queue if the publisher appeals.`,
      );
      setReason("");
      await loadStrikes();
    } catch (caught) {
      setIssueError(
        caught instanceof HardwareKeyError
          ? caught.message
          : problemMessage(caught),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page page-wide">
      <h1>Strikes</h1>
      <p>
        Senior reviewers only. Issuing a strike first prompts for your
        hardware key; the service checks tier server-side and any refusal is
        shown verbatim.
      </p>

      <section className="panel" aria-labelledby="issue-heading">
        <h2 id="issue-heading">Issue a strike</h2>
        <form
          className="form-stack"
          onSubmit={(event) => event.preventDefault()}
          noValidate
        >
          <div className="field">
            <label htmlFor="strike-org">Organization ID</label>
            <input
              id="strike-org"
              type="text"
              className="input"
              value={orgId}
              onChange={(event) => setOrgId(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="strike-slug">
              Agent slug (optional — omit for an organization-wide strike)
            </label>
            <input
              id="strike-slug"
              type="text"
              className="input"
              value={agentSlug}
              onChange={(event) => setAgentSlug(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="strike-reason">Reason</label>
            <textarea
              id="strike-reason"
              className="textarea"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </div>
        </form>
        <p role="status" aria-live="polite">
          {busy ? "Waiting for hardware key prompt…" : ""}
        </p>
        {issueError ? (
          <div className="alert" role="alert">
            <p>{issueError}</p>
          </div>
        ) : null}
        {result ? <p role="status">{result}</p> : null}
        <div className="actions-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !orgId.trim() || !reason.trim()}
            onClick={() => void handleIssue()}
          >
            {busy ? "Working…" : "Issue strike"}
          </button>
        </div>
      </section>

      <section className="panel" aria-labelledby="strikes-list-heading">
        <h2 id="strikes-list-heading">Issued strikes</h2>
        {listState === "loading" ? (
          <p role="status">Loading strikes…</p>
        ) : listState === "unavailable" ? (
          <p>
            No reviewer strike-list endpoint is available in this deployment
            ({listMessage ?? "unavailable"}). Strikes you issue appear in the{" "}
            <a href="/appeals">appeals queue</a> if the publisher appeals them,
            and in the publisher&apos;s own strike list.
          </p>
        ) : listState === "error" ? (
          <>
            <p role="alert">{listMessage}</p>
            <p>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void loadStrikes()}
              >
                Try again
              </button>
            </p>
          </>
        ) : strikes.length === 0 ? (
          <>
            <p>No strikes are listed for reviewers in this deployment.</p>
            <p>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void loadStrikes()}
              >
                Refresh strikes
              </button>
            </p>
          </>
        ) : (
          <table className="queue-table">
            <caption>Strikes issued by reviewers</caption>
            <thead>
              <tr>
                <th scope="col">Organization</th>
                <th scope="col">Agent</th>
                <th scope="col">Reason</th>
                <th scope="col">Issued</th>
              </tr>
            </thead>
            <tbody>
              {strikes.map((strike) => (
                <tr key={strike.id}>
                  <td data-label="Organization">{strike.orgId ?? "—"}</td>
                  <td data-label="Agent">{strike.agentSlug ?? "Organization-wide"}</td>
                  <td data-label="Reason">{strike.reason ?? "—"}</td>
                  <td data-label="Issued">
                    {strike.createdAt
                      ? new Date(strike.createdAt).toLocaleString()
                      : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
