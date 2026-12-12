"use client";

/**
 * Appeals (D6). Lists GET /dev/v1/review/appeals and decides each with a
 * hardware step-up. separation_of_duties (decider == striker) and every
 * other refusal is shown verbatim from the service.
 */

import { useCallback, useEffect, useState } from "react";
import {
  HardwareKeyError,
  decideAppeal,
  getAppeals,
  isUnavailableError,
  problemMessage,
  startHardwareStepUp,
  type AppealItem,
} from "@/lib/reviewApi";

export default function AppealsPage() {
  const [items, setItems] = useState<AppealItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<"uphold" | "overturn">("uphold");
  const [decisionMessage, setDecisionMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [decideError, setDecideError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setUnavailable(null);
    setError(null);
    try {
      const result = await getAppeals();
      setItems(result.items);
    } catch (caught) {
      setItems([]);
      if (isUnavailableError(caught)) {
        setUnavailable(
          `${problemMessage(caught)} Appeals could not be loaded; this is not an empty queue.`,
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

  async function handleDecide() {
    if (!selectedId || !decisionMessage.trim()) return;
    setBusy(true);
    setResult(null);
    setDecideError(null);
    try {
      const assertion = await startHardwareStepUp();
      await decideAppeal(selectedId, {
        outcome,
        decisionMessage: decisionMessage.trim(),
        assertion,
      });
      setResult(
        `Appeal decided: ${outcome}. The publisher is notified with your message.`,
      );
      setDecisionMessage("");
      await load();
    } catch (caught) {
      setDecideError(
        caught instanceof HardwareKeyError
          ? caught.message
          : problemMessage(caught),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page page-wide" aria-busy={loading}>
      <h1>Appeals</h1>
      <p className="page-intro">
        Publisher appeals against strikes. Deciding an appeal first prompts
        for your hardware key; the reviewer who issued the strike cannot
        decide it, and the service enforces that server-side.
      </p>
      <p role="status" aria-live="polite">
        {loading ? "Loading appeals…" : ""}
      </p>

      {loading ? (
        <section className="panel" aria-labelledby="appeals-loading-heading">
          <h2 id="appeals-loading-heading">Loading appeals</h2>
          <p className="hint">
            Nothing is listed until the service responds. A failed load is
            reported as such — never as an empty queue.
          </p>
        </section>
      ) : null}

      {unavailable ? (
        <section className="panel" aria-labelledby="appeals-unavailable-heading">
          <h2 id="appeals-unavailable-heading">Appeals service not connected</h2>
          <p>{unavailable}</p>
          <button type="button" className="btn btn-secondary" onClick={() => void load()}>
            Try again
          </button>
        </section>
      ) : null}

      {error ? (
        <div className="alert" role="alert">
          <p>{error}</p>
          <button type="button" className="btn btn-secondary" onClick={() => void load()}>
            Try again
          </button>
        </div>
      ) : null}

      {!loading && !unavailable && !error && items.length === 0 ? (
        <section className="panel" aria-labelledby="appeals-empty-heading">
          <h2 id="appeals-empty-heading">No appeals waiting</h2>
          <p>
            The appeals queue loaded successfully and no publisher appeals are
            waiting for a decision.
          </p>
          <p>
            <button type="button" className="btn btn-secondary" onClick={() => void load()}>
              Refresh appeals
            </button>
          </p>
        </section>
      ) : null}

      {items.length > 0 ? (
        <>
          <table className="queue-table">
            <caption>Publisher appeals awaiting a reviewer decision</caption>
            <thead>
              <tr>
                <th scope="col">Agent</th>
                <th scope="col">Organization</th>
                <th scope="col">Appeal</th>
                <th scope="col">Status</th>
                <th scope="col">Open</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id} className={item.id === selectedId ? "is-selected" : undefined}>
                  <td data-label="Agent">{item.agentSlug ?? "—"}</td>
                  <td data-label="Organization">{item.orgId ?? "—"}</td>
                  <td data-label="Appeal">{item.body ?? item.reason ?? "—"}</td>
                  <td data-label="Status">
                    <span className="badge">
                      {item.status ?? item.outcome ?? "open"}
                    </span>
                  </td>
                  <td className="cell-action">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      aria-label={`Decide appeal for ${item.agentSlug ?? "this agent"}${item.id === selectedId ? " (currently open below)" : ""}`}
                      aria-current={item.id === selectedId ? true : undefined}
                      onClick={() => {
                        setSelectedId(item.id);
                        setResult(null);
                        setDecideError(null);
                      }}
                    >
                      Decide
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {selectedId ? (
            <section className="panel case-panel" aria-labelledby="decide-heading">
              <h2 id="decide-heading">Decide appeal</h2>
              <p>
                Appeal <code>{selectedId}</code>. The reviewer who issued the
                strike cannot decide this appeal (separation of duties) — the
                service enforces that and any refusal is shown verbatim.
              </p>
              <form
                className="form-stack"
                onSubmit={(event) => event.preventDefault()}
                noValidate
              >
                <div className="field">
                  <label htmlFor="appeal-outcome">Outcome</label>
                  <select
                    id="appeal-outcome"
                    className="select"
                    value={outcome}
                    onChange={(event) =>
                      setOutcome(event.target.value as "uphold" | "overturn")
                    }
                  >
                    <option value="uphold">Uphold the strike</option>
                    <option value="overturn">Overturn the strike</option>
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="appeal-message">Decision message</label>
                  <textarea
                    id="appeal-message"
                    className="textarea"
                    value={decisionMessage}
                    onChange={(event) => setDecisionMessage(event.target.value)}
                  />
                </div>
              </form>
              <p role="status" aria-live="polite">
                {busy ? "Waiting for hardware key prompt…" : ""}
              </p>
              {decideError ? (
                <div className="alert" role="alert">
                  <p>{decideError}</p>
                </div>
              ) : null}
              {result ? (
                <p role="status">{result}</p>
              ) : null}
              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || !decisionMessage.trim()}
                  onClick={() => void handleDecide()}
                >
                  {busy ? "Working…" : "Record decision"}
                </button>
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
