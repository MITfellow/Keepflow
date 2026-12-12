"use client";

/**
 * Review queue (D6). Loads GET /dev/v1/review/queue with the session
 * cookie. A 403 reviewer_not_enrolled / reviewer_sso_required shows the
 * honest gate panel (hardware-key registration) instead of an empty
 * queue. Selecting a row opens the case panel below: manifest summary,
 * decision form (hardware step-up before every mutation), messages
 * thread for the latest decision recorded in this session, and
 * rollout / guardrail / agent actions.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  HardwareKeyError,
  ReviewApiError,
  formatEvalScores,
  formatSubmittedAge,
  getQueue,
  guardrailCheck,
  pauseRollout,
  postDecision,
  postDecisionMessage,
  problemCode,
  problemMessage,
  registerHardwareKey,
  revokeAgent,
  rollbackAgent,
  setRollout,
  startHardwareStepUp,
  takedownAgent,
  type QueueItem,
  type ReviewDecisionKind,
  type ReviewDecisionRecord,
  type RolloutState,
} from "@/lib/reviewApi";

type GateKind = "not_enrolled" | "sso_required" | "hardware_invalid" | null;

function decisionLabel(decision: string): string {
  switch (decision) {
    case "approve":
      return "Approved";
    case "changes_requested":
      return "Changes requested";
    case "reject":
      return "Rejected";
    case "suspend":
      return "Suspended";
    default:
      return decision;
  }
}

export default function QueuePage() {
  const [items, setItems] = useState<QueueItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [gate, setGate] = useState<GateKind>(null);
  const [registerBusy, setRegisterBusy] = useState(false);
  const [registerMessage, setRegisterMessage] = useState<string | null>(null);

  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(
    null,
  );
  const [publicMessage, setPublicMessage] = useState("");
  const [internalNotes, setInternalNotes] = useState("");
  const [scheduledAt, setScheduledAt] = useState("");
  const [decisionBusy, setDecisionBusy] = useState<ReviewDecisionKind | null>(
    null,
  );
  const [decisionResult, setDecisionResult] =
    useState<ReviewDecisionRecord | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [decisionCode, setDecisionCode] = useState<string | undefined>(
    undefined,
  );
  const [replyBody, setReplyBody] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);

  const [rolloutPercent, setRolloutPercent] = useState("10");
  const [rolloutBusy, setRolloutBusy] = useState<string | null>(null);
  const [rolloutResult, setRolloutResult] = useState<RolloutState | null>(
    null,
  );
  const [rolloutError, setRolloutError] = useState<string | null>(null);
  const [agentActionValue, setAgentActionValue] = useState("");
  const [agentBusy, setAgentBusy] = useState<string | null>(null);
  const [agentResult, setAgentResult] = useState<string | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);
  const caseHeadingRef = useRef<HTMLHeadingElement>(null);

  const loadQueue = useCallback(async () => {
    setLoading(true);
    setUnavailable(null);
    setError(null);
    setGate(null);
    try {
      const result = await getQueue();
      setItems(result.items);
    } catch (caught) {
      setItems([]);
      const code = problemCode(caught);
      if (code === "reviewer_not_enrolled") {
        setGate("not_enrolled");
      } else if (code === "reviewer_sso_required") {
        setGate("sso_required");
      } else if (code === "hardware_key_invalid") {
        setGate("hardware_invalid");
      } else if (
        caught instanceof ReviewApiError &&
        caught.isUnavailable
      ) {
        setUnavailable(
          `${problemMessage(caught)} The queue could not be loaded; this is not an empty queue.`,
        );
      } else {
        setError(problemMessage(caught));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue]);

  const selected =
    items.find((item) => item.versionId === selectedVersionId) ?? null;

  async function handleRegister() {
    setRegisterBusy(true);
    setRegisterMessage(null);
    try {
      await registerHardwareKey();
      setRegisterMessage(
        "Hardware key registered. Retrying the queue load…",
      );
      await loadQueue();
    } catch (caught) {
      setRegisterMessage(
        caught instanceof HardwareKeyError
          ? caught.message
          : problemMessage(caught),
      );
    } finally {
      setRegisterBusy(false);
    }
  }

  async function handleDecision(decision: ReviewDecisionKind) {
    if (!selected) return;
    setDecisionBusy(decision);
    setDecisionError(null);
    setDecisionCode(undefined);
    setDecisionResult(null);
    try {
      const assertion = await startHardwareStepUp();
      const record = await postDecision(selected.versionId, {
        decision,
        publicMessage: publicMessage.trim() || undefined,
        internalNotes: internalNotes.trim() || undefined,
        scheduledAt:
          decision === "approve" && scheduledAt
            ? new Date(scheduledAt).toISOString()
            : undefined,
        assertion,
      });
      setDecisionResult(record);
    } catch (caught) {
      setDecisionCode(problemCode(caught));
      if (caught instanceof HardwareKeyError) {
        setDecisionError(caught.message);
      } else if (problemCode(caught) === "mandatory_evals_missing") {
        const fields =
          caught instanceof ReviewApiError ? caught.fields : [];
        const suites = fields
          .map((field) => field.message ?? field.issue ?? field.path)
          .filter(Boolean)
          .join("; ");
        setDecisionError(
          `${problemMessage(caught)}${suites ? ` Missing suites/conditions: ${suites}.` : ""}`,
        );
      } else {
        setDecisionError(problemMessage(caught));
      }
    } finally {
      setDecisionBusy(null);
    }
  }

  async function handleReply() {
    if (!decisionResult || !replyBody.trim()) return;
    setReplyBusy(true);
    setReplyError(null);
    try {
      const assertion = await startHardwareStepUp();
      const message = await postDecisionMessage(
        decisionResult.id,
        replyBody.trim(),
        assertion,
      );
      setDecisionResult((previous) =>
        previous
          ? {
              ...previous,
              messages: [...(previous.messages ?? []), message],
            }
          : previous,
      );
      setReplyBody("");
    } catch (caught) {
      setReplyError(
        caught instanceof HardwareKeyError
          ? caught.message
          : problemMessage(caught),
      );
    } finally {
      setReplyBusy(false);
    }
  }

  async function handleRollout(action: "set" | "pause" | "guardrail") {
    if (!selected) return;
    setRolloutBusy(action);
    setRolloutError(null);
    setRolloutResult(null);
    try {
      const assertion = await startHardwareStepUp();
      let result: RolloutState;
      if (action === "set") {
        const percent = Number.parseInt(rolloutPercent, 10);
        if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
          setRolloutError("Enter a whole percent between 0 and 100.");
          return;
        }
        result = await setRollout(selected.versionId, percent, assertion);
      } else if (action === "pause") {
        result = await pauseRollout(selected.versionId, assertion);
      } else {
        result = await guardrailCheck(selected.versionId, assertion);
      }
      setRolloutResult(result);
    } catch (caught) {
      setRolloutError(
        caught instanceof HardwareKeyError
          ? caught.message
          : problemMessage(caught),
      );
    } finally {
      setRolloutBusy(null);
    }
  }

  async function handleAgentAction(action: "rollback" | "revoke" | "takedown") {
    if (!selected) return;
    setAgentBusy(action);
    setAgentError(null);
    setAgentResult(null);
    const value = agentActionValue.trim();
    if (!value) {
      setAgentError(
        action === "rollback"
          ? "Enter the version to roll back to."
          : "Enter a reason for this action.",
      );
      setAgentBusy(null);
      return;
    }
    try {
      const assertion = await startHardwareStepUp();
      if (action === "rollback") {
        await rollbackAgent(selected.slug, value, assertion);
        setAgentResult(`Rollback requested to version ${value}.`);
      } else if (action === "revoke") {
        await revokeAgent(selected.slug, value, assertion);
        setAgentResult("Agent revoked.");
      } else {
        await takedownAgent(selected.slug, value, assertion);
        setAgentResult("Agent taken down (senior action).");
      }
    } catch (caught) {
      setAgentError(
        caught instanceof HardwareKeyError
          ? caught.message
          : problemMessage(caught),
      );
    } finally {
      setAgentBusy(null);
    }
  }

  const manifestName =
    selected?.manifest?.name ?? selected?.name ?? selected?.slug;
  const manifestTagline =
    selected?.manifest?.tagline ?? selected?.tagline;
  const manifestPermissions =
    selected?.manifest?.permissions ?? selected?.permissions ?? [];
  const evalScores = formatEvalScores(selected?.latestEvalScores);
  const missingEvals = selected?.missingMandatoryEvals ?? [];
  const approveDisabledReason =
    missingEvals.length > 0
      ? `Approve is blocked until mandatory evals run: ${missingEvals.join(", ")}.`
      : null;
  const wideningCount = items.filter((item) => item.widening).length;
  const missingEvalCount = items.filter(
    (item) => (item.missingMandatoryEvals ?? []).length > 0,
  ).length;

  return (
    <div className="page page-wide" aria-busy={loading}>
      <h1>Review queue</h1>
      <p className="page-intro">
        Submitted agent versions waiting for a reviewer decision. Open a case
        to read its evidence, then record one decision — every mutation first
        prompts for your hardware key, and service refusals are shown
        verbatim.
      </p>

      <p role="status" aria-live="polite">
        {loading ? "Loading the review queue…" : ""}
      </p>

      {loading ? (
        <section className="panel" aria-labelledby="queue-loading-heading">
          <h2 id="queue-loading-heading">Loading the review queue</h2>
          <p className="hint">
            Nothing is listed until the service responds. A slow or failed
            load is reported as such — never as an empty queue.
          </p>
        </section>
      ) : null}

      {unavailable ? (
        <section className="panel" aria-labelledby="queue-unavailable-heading">
          <h2 id="queue-unavailable-heading">Review service not connected</h2>
          <p>{unavailable}</p>
          <p>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void loadQueue()}
            >
              Try again
            </button>
          </p>
        </section>
      ) : null}

      {error ? (
        <div className="alert" role="alert">
          <p>{error}</p>
          <button
            type="button"
            className="btn btn-secondary"
            onClick={() => void loadQueue()}
          >
            Try again
          </button>
        </div>
      ) : null}

      {gate ? (
        <section className="panel" aria-labelledby="gate-heading">
          <h2 id="gate-heading">
            {gate === "sso_required"
              ? "Reviewer SSO required"
              : gate === "hardware_invalid"
                ? "Hardware key rejected"
                : "Hardware key not enrolled"}
          </h2>
          <p>
            <span className="badge badge-warn">
              Action needed before you can review
            </span>
          </p>
          <p>
            {gate === "sso_required"
              ? "Your session is not a reviewer SSO session. Sign in through your organization identity provider as a reviewer, then retry. A password-only or admin-flag session is never accepted here."
              : gate === "hardware_invalid"
                ? "The service rejected the hardware-key proof for this session. Re-register your key below, or sign in again with reviewer SSO."
                : "This reviewer session has no hardware key enrolled. Review mutations require a WebAuthn assertion from an enrolled key, checked server-side on every call."}
          </p>
          <p>
            <button
              type="button"
              className="btn btn-primary"
              disabled={registerBusy}
              onClick={() => void handleRegister()}
            >
              {registerBusy ? "Waiting for hardware key…" : "Register hardware key"}
            </button>{" "}
            <button
              type="button"
              className="btn btn-secondary"
              disabled={registerBusy}
              onClick={() => void loadQueue()}
            >
              Retry
            </button>
          </p>
          {registerMessage ? (
            <p role="alert">{registerMessage}</p>
          ) : null}
          <p className="note">
            Registration uses this browser&apos;s WebAuthn prompt. If no key
            is available, the browser will say so plainly — nothing is
            enrolled silently.
          </p>
        </section>
      ) : null}

      {!loading && !unavailable && !error && !gate ? (
        <>
          {items.length === 0 ? (
            <section className="panel" aria-labelledby="queue-empty-heading">
              <h2 id="queue-empty-heading">No submissions waiting</h2>
              <p>
                The queue loaded successfully and no agent versions are
                waiting for review right now.
              </p>
              <p>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => void loadQueue()}
                >
                  Refresh queue
                </button>
              </p>
            </section>
          ) : (
            <>
              <ul className="summary-strip" aria-label="Queue summary">
                <li>
                  <span className="badge">{items.length} waiting</span>
                </li>
                {wideningCount > 0 ? (
                  <li>
                    <span className="badge badge-danger">
                      {wideningCount} widening — senior tier required
                    </span>
                  </li>
                ) : null}
                {missingEvalCount > 0 ? (
                  <li>
                    <span className="badge badge-warn">
                      {missingEvalCount} missing mandatory evals
                    </span>
                  </li>
                ) : null}
              </ul>
              <table className="queue-table">
                <caption>Submitted agent versions awaiting review</caption>
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Version</th>
                  <th scope="col">Publisher</th>
                  <th scope="col">Submitted</th>
                  <th scope="col">Flags</th>
                  <th scope="col">Latest eval scores</th>
                  <th scope="col">Open</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr
                    key={item.versionId}
                    className={
                      item.versionId === selectedVersionId
                        ? "is-selected"
                        : undefined
                    }
                  >
                    <td data-label="Agent">
                      <code>{item.slug}</code>
                      {item.manifest?.name ?? item.name ? (
                        <span className="hint">
                          {" "}
                          — {item.manifest?.name ?? item.name}
                        </span>
                      ) : null}
                    </td>
                    <td data-label="Version">{item.version}</td>
                    <td data-label="Publisher">{item.publisherSlug ?? "—"}</td>
                    <td data-label="Submitted">{formatSubmittedAge(item.submittedAt)}</td>
                    <td data-label="Flags">
                      {item.widening ? (
                        <span className="badge badge-danger">Widening</span>
                      ) : null}{" "}
                      {(item.missingMandatoryEvals ?? []).length > 0 ? (
                        <span className="badge badge-warn">
                          Missing evals:{" "}
                          {(item.missingMandatoryEvals ?? []).join(", ")}
                        </span>
                      ) : null}
                      {!item.widening &&
                      (item.missingMandatoryEvals ?? []).length === 0
                        ? "—"
                        : null}
                    </td>
                    <td data-label="Latest eval scores">
                      {formatEvalScores(item.latestEvalScores).length > 0
                        ? formatEvalScores(item.latestEvalScores)
                            .map((entry) => `${entry.suite}: ${entry.score}`)
                            .join("; ")
                        : "—"}
                    </td>
                    <td className="cell-action">
                      <button
                        type="button"
                        className="btn btn-secondary"
                        aria-current={
                          item.versionId === selectedVersionId
                            ? true
                            : undefined
                        }
                        aria-label={
                          item.versionId === selectedVersionId
                            ? `Open case for ${item.slug} version ${item.version} (currently open below)`
                            : `Open case for ${item.slug} version ${item.version}`
                        }
                        onClick={() => {
                          setSelectedVersionId(item.versionId);
                          setDecisionResult(null);
                          setDecisionError(null);
                          setRolloutResult(null);
                          setRolloutError(null);
                          setAgentResult(null);
                          setAgentError(null);
                          requestAnimationFrame(() =>
                            caseHeadingRef.current?.focus(),
                          );
                        }}
                      >
                        Open case
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
              </table>
            </>
          )}

          {selected ? (
            <section
              className="panel case-panel"
              aria-labelledby="case-heading"
            >
              <h2 id="case-heading" ref={caseHeadingRef} tabIndex={-1}>
                Case: <code>{selected.slug}</code> v{selected.version}
              </h2>
              <p className="case-meta">
                Publisher {selected.publisherSlug ?? "—"} · state{" "}
                {selected.state} · {formatSubmittedAge(selected.submittedAt)}
                {selected.submittedAt
                  ? ` (submitted ${new Date(selected.submittedAt).toLocaleString()})`
                  : ""}
              </p>

              {selected.widening ? (
                <p>
                  <span className="badge badge-danger">Widening detected</span>{" "}
                  Senior tier required — widening detected. A senior reviewer
                  must approve widening permission surfaces.
                </p>
              ) : null}
              {missingEvals.length > 0 ? (
                <p role="alert">
                  Missing mandatory evals: {missingEvals.join(", ")}. Approve
                  will be refused by the service (mandatory_evals_missing)
                  until these suites have run.
                </p>
              ) : null}

              <h3>Manifest summary</h3>
              <dl>
                <dt>Name</dt>
                <dd>{manifestName ?? "—"}</dd>
                {manifestTagline ? (
                  <>
                    <dt>Tagline</dt>
                    <dd>{manifestTagline}</dd>
                  </>
                ) : null}
                <dt>Permissions</dt>
                <dd>
                  {manifestPermissions.length > 0 ? (
                    <ul>
                      {manifestPermissions.map((permission, index) => (
                        <li key={`${permission.scope ?? "permission"}-${index}`}>
                          {permission.scope ?? "permission"}
                          {permission.justification
                            ? ` — ${permission.justification}`
                            : ""}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    "No permission list was included with this queue item."
                  )}
                </dd>
                <dt>Latest eval scores</dt>
                <dd>
                  {evalScores.length > 0
                    ? evalScores
                        .map((entry) => `${entry.suite}: ${entry.score}`)
                        .join("; ")
                    : "No eval scores included."}
                </dd>
              </dl>

              <h3>Version changes</h3>
              <p className="hint">
                No diff against the previous version is included with this
                queue item in this deployment. Judge this version from the
                manifest summary and eval scores above; nothing is listed
                here rather than invented.
              </p>

              <h3>Publisher history</h3>
              <p className="hint">
                No publisher history is included with this queue item in this
                deployment, so none is shown. The publisher for this case is{" "}
                {selected.publisherSlug ?? "not named in this queue item"}.
              </p>

              <h3>Decision</h3>
              <p className="hint">
                Every decision first prompts for your hardware key
                (step-up), then posts to the service. Refusals are shown
                verbatim. If you cancel the hardware-key prompt, nothing is
                sent and you can try again. The exact action you choose is
                the button you press below: Approve, Request changes, Reject,
                or Suspend.
              </p>
              <form
                className="form-stack"
                onSubmit={(event) => event.preventDefault()}
                noValidate
              >
                <div className="field">
                  <label htmlFor="review-public-message">
                    Public message (shown to the publisher)
                  </label>
                  <textarea
                    id="review-public-message"
                    className="textarea"
                    value={publicMessage}
                    onChange={(event) => setPublicMessage(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="review-internal-notes">
                    Internal notes (reviewers only)
                  </label>
                  <textarea
                    id="review-internal-notes"
                    className="textarea"
                    value={internalNotes}
                    onChange={(event) => setInternalNotes(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="review-scheduled-at">
                    Scheduled-at (approve only, optional)
                  </label>
                  <input
                    id="review-scheduled-at"
                    type="datetime-local"
                    className="input"
                    value={scheduledAt}
                    onChange={(event) => setScheduledAt(event.target.value)}
                  />
                </div>
              </form>

              <p role="status" aria-live="polite">
                {decisionBusy
                  ? "Waiting for hardware key prompt…"
                  : ""}
              </p>

              {decisionError ? (
                <div className="alert" role="alert">
                  <p>{decisionError}</p>
                  {decisionCode ? (
                    <p className="hint">
                      Server code: <code>{decisionCode}</code>
                    </p>
                  ) : null}
                </div>
              ) : null}

              {approveDisabledReason ? (
                <p className="hint" id="approve-blocked-reason">
                  {approveDisabledReason}
                </p>
              ) : null}

              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    decisionBusy !== null || missingEvals.length > 0
                  }
                  onClick={() => void handleDecision("approve")}
                >
                  {decisionBusy === "approve"
                    ? "Approving…"
                    : "Approve"}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={decisionBusy !== null}
                  onClick={() => void handleDecision("changes_requested")}
                >
                  {decisionBusy === "changes_requested"
                    ? "Working…"
                    : "Request changes"}
                </button>
                <span
                  className="actions-group"
                  role="group"
                  aria-label="Destructive decisions"
                >
                  <button
                    type="button"
                    className="btn btn-danger-outline"
                    disabled={decisionBusy !== null}
                    onClick={() => void handleDecision("reject")}
                  >
                    {decisionBusy === "reject" ? "Working…" : "Reject"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={decisionBusy !== null}
                    onClick={() => void handleDecision("suspend")}
                  >
                    {decisionBusy === "suspend" ? "Working…" : "Suspend"}
                  </button>
                </span>
              </div>

              {decisionResult ? (
                <div className="alert" role="status">
                  <p>
                    Decision recorded: {decisionLabel(decisionResult.decision)}{" "}
                    (id <code>{decisionResult.id}</code>)
                    {decisionResult.requiresReapproval
                      ? " — requires re-approval for rollout"
                      : ""}
                  </p>
                  {decisionResult.publicMessage ? (
                    <p>Public message: {decisionResult.publicMessage}</p>
                  ) : null}
                </div>
              ) : null}

              <h3>Messages</h3>
              {decisionResult ? (
                <>
                  {(decisionResult.messages ?? []).length > 0 ? (
                    <ul className="thread-list">
                      {(decisionResult.messages ?? []).map((message, index) => (
                        <li
                          key={message.id ?? `${message.createdAt ?? "m"}-${index}`}
                          className="thread-item"
                        >
                          <p>{message.body ?? "(empty message)"}</p>
                          <p className="hint">
                            {message.authorRole ?? "reviewer"}
                            {message.createdAt
                              ? ` · ${new Date(message.createdAt).toLocaleString()}`
                              : ""}
                          </p>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p>No messages on this decision yet.</p>
                  )}
                  <div className="field">
                    <label htmlFor="review-reply">Reply to publisher</label>
                    <textarea
                      id="review-reply"
                      className="textarea"
                      value={replyBody}
                      onChange={(event) => setReplyBody(event.target.value)}
                    />
                  </div>
                  {replyError ? (
                    <p role="alert">{replyError}</p>
                  ) : null}
                  <div className="actions-row">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={replyBusy || !replyBody.trim()}
                      onClick={() => void handleReply()}
                    >
                      {replyBusy ? "Waiting for hardware key…" : "Send reply"}
                    </button>
                  </div>
                </>
              ) : (
                <p>
                  No decision has been recorded for this case in this session.
                  The message thread appears here after you record a decision;
                  there is no global history endpoint in this deployment.
                </p>
              )}

              <h3>Rollout &amp; agent actions</h3>
              <p className="hint">
                Rollout percent, pause, and guardrail checks also require a
                hardware step-up. Revoke, takedown, and rollback are
                senior-gated where the service says so.
              </p>
              <div className="field">
                <label htmlFor="rollout-percent">Rollout percent (0–100)</label>
                <input
                  id="rollout-percent"
                  type="number"
                  min={0}
                  max={100}
                  className="input"
                  value={rolloutPercent}
                  onChange={(event) => setRolloutPercent(event.target.value)}
                />
              </div>
              {rolloutError ? <p role="alert">{rolloutError}</p> : null}
              {rolloutResult ? (
                <p role="status">
                  Rollout: {rolloutResult.percent ?? "—"}% · state{" "}
                  {rolloutResult.state ?? "—"}
                  {rolloutResult.tripped
                    ? ` · guardrail tripped${rolloutResult.reason ? `: ${rolloutResult.reason}` : ""}`
                    : ""}
                </p>
              ) : null}
              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={rolloutBusy !== null}
                  onClick={() => void handleRollout("set")}
                >
                  Set rollout
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={rolloutBusy !== null}
                  onClick={() => void handleRollout("pause")}
                >
                  Pause rollout
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={rolloutBusy !== null}
                  onClick={() => void handleRollout("guardrail")}
                >
                  Run guardrail check
                </button>
              </div>

              <div className="field">
                <label htmlFor="agent-action-value">
                  Rollback target version, or reason for revoke / takedown
                </label>
                <input
                  id="agent-action-value"
                  type="text"
                  className="input"
                  value={agentActionValue}
                  onChange={(event) => setAgentActionValue(event.target.value)}
                />
              </div>
              {agentError ? <p role="alert">{agentError}</p> : null}
              {agentResult ? <p role="status">{agentResult}</p> : null}
              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={agentBusy !== null}
                  onClick={() => void handleAgentAction("rollback")}
                >
                  Roll back
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={agentBusy !== null}
                  onClick={() => void handleAgentAction("revoke")}
                >
                  Revoke agent
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={agentBusy !== null}
                  onClick={() => void handleAgentAction("takedown")}
                >
                  Take down (senior)
                </button>
              </div>
            </section>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
