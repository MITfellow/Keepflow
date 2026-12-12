"use client";

/**
 * /releases/submissions (D6 publisher view): versions with plain-language
 * states (via getOrgAgent), the reviewer decision thread for the selected
 * agent (GET review-decisions + reply box), a "create new version" form
 * when the latest decision requests changes, and the agent's strikes with
 * an appeal form per strike. Every service refusal is shown as sent;
 * unavailable (404/501/503/network) states never render as empty success.
 */

import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Select, TextArea, TextField } from "@agentstore/ui";
import type { StatusTone } from "@agentstore/ui";
import {
  createAgentVersion,
  getOrgAgent,
  isUnavailableError,
  listAgentStrikes,
  listOrgAgents,
  listReviewDecisions,
  problemMessage,
  readStoredOrgId,
  replyReviewDecision,
  submitStrikeAppeal,
  type AgentStrikeItem,
  type OrgAgentDetail,
  type OrgAgentSummary,
  type ReviewDecisionItem,
} from "@/lib/devApi";
import { EmptyState } from "@/components/EmptyState";

function toneForState(state: string): StatusTone {
  switch (state) {
    case "live":
    case "published":
    case "approved":
      return "success";
    case "changes_requested":
      return "warning";
    case "rejected":
    case "suspended":
    case "revoked":
      return "danger";
    case "submitted":
    case "in_review":
    case "scheduled":
    case "rolling_out":
      return "info";
    default:
      return "neutral";
  }
}

function stateLabel(state: string): string {
  const spaced = state.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function shortHash(hash?: string): string {
  if (!hash) return "—";
  return hash.length > 16 ? `${hash.slice(0, 12)}…` : hash;
}

function formatDateTime(value?: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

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

export default function SubmissionsPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  const [agents, setAgents] = useState<OrgAgentSummary[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsUnavailable, setAgentsUnavailable] = useState<string | null>(
    null,
  );
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [selectedSlug, setSelectedSlug] = useState("");

  const [agentDetail, setAgentDetail] = useState<OrgAgentDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailUnavailable, setDetailUnavailable] = useState<string | null>(
    null,
  );
  const [detailError, setDetailError] = useState<string | null>(null);

  const [decisions, setDecisions] = useState<ReviewDecisionItem[]>([]);
  const [decisionsLoading, setDecisionsLoading] = useState(false);
  const [decisionsUnavailable, setDecisionsUnavailable] = useState<
    string | null
  >(null);
  const [decisionsError, setDecisionsError] = useState<string | null>(null);

  const [strikes, setStrikes] = useState<AgentStrikeItem[]>([]);
  const [strikesState, setStrikesState] = useState<
    "idle" | "loading" | "ok" | "unavailable" | "error"
  >("idle");
  const [strikesMessage, setStrikesMessage] = useState<string | null>(null);

  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [replyBusyId, setReplyBusyId] = useState<string | null>(null);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [replySuccess, setReplySuccess] = useState<string | null>(null);

  const [newVersion, setNewVersion] = useState("");
  const [versionBusy, setVersionBusy] = useState(false);
  const [versionError, setVersionError] = useState<string | null>(null);
  const [versionSuccess, setVersionSuccess] = useState<string | null>(null);

  const [appealDrafts, setAppealDrafts] = useState<Record<string, string>>({});
  const [appealBusyId, setAppealBusyId] = useState<string | null>(null);
  const [appealErrors, setAppealErrors] = useState<Record<string, string>>({});
  const [appealDone, setAppealDone] = useState<Record<string, boolean>>({});

  const loadAgents = useCallback(async (id: string) => {
    setAgentsLoading(true);
    setAgentsUnavailable(null);
    setAgentsError(null);
    try {
      const result = await listOrgAgents(id);
      setAgents(Array.isArray(result.items) ? result.items : []);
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
  }, []);

  const loadAgentThread = useCallback(async (id: string, slug: string) => {
    setDetailLoading(true);
    setDecisionsLoading(true);
    setStrikesState("loading");
    setDetailUnavailable(null);
    setDetailError(null);
    setDecisionsUnavailable(null);
    setDecisionsError(null);
    setStrikesMessage(null);
    setReplyError(null);
    setReplySuccess(null);
    setVersionSuccess(null);
    setVersionError(null);

    try {
      const detail = await getOrgAgent(id, slug);
      setAgentDetail(detail);
    } catch (error) {
      setAgentDetail(null);
      if (isUnavailableError(error)) {
        setDetailUnavailable(
          `${problemMessage(error)} Versions for “${slug}” could not be loaded.`,
        );
      } else {
        setDetailError(problemMessage(error));
      }
    } finally {
      setDetailLoading(false);
    }

    try {
      const result = await listReviewDecisions(id, slug);
      setDecisions(result.items);
    } catch (error) {
      setDecisions([]);
      if (isUnavailableError(error)) {
        setDecisionsUnavailable(
          `${problemMessage(error)} Review decisions could not be loaded.`,
        );
      } else {
        setDecisionsError(problemMessage(error));
      }
    } finally {
      setDecisionsLoading(false);
    }

    try {
      const result = await listAgentStrikes(id, slug);
      setStrikes(result.items);
      setStrikesState("ok");
    } catch (error) {
      setStrikes([]);
      setStrikesState(isUnavailableError(error) ? "unavailable" : "error");
      setStrikesMessage(problemMessage(error));
    }
  }, []);

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void loadAgents(stored);
    }
    // Mount-only org read, mirroring /releases.
  }, [loadAgents]);

  useEffect(() => {
    if (orgId && selectedSlug) {
      void loadAgentThread(orgId, selectedSlug);
    }
    // Reload only when the org or chosen agent changes.
  }, [orgId, selectedSlug, loadAgentThread]);

  async function handleReply(decision: ReviewDecisionItem) {
    if (!orgId || !selectedSlug) return;
    const body = (replyDrafts[decision.id] ?? "").trim();
    if (!body) {
      setReplyError("Write a reply before sending.");
      return;
    }
    setReplyBusyId(decision.id);
    setReplyError(null);
    setReplySuccess(null);
    try {
      const message = await replyReviewDecision(
        orgId,
        selectedSlug,
        decision.id,
        body,
      );
      setDecisions((previous) =>
        previous.map((item) =>
          item.id === decision.id
            ? { ...item, messages: [...(item.messages ?? []), message] }
            : item,
        ),
      );
      setReplyDrafts((previous) => ({ ...previous, [decision.id]: "" }));
      setReplySuccess("Reply sent to the reviewer thread.");
    } catch (error) {
      setReplyError(
        isUnavailableError(error)
          ? `${problemMessage(error)} Your reply was not sent.`
          : problemMessage(error),
      );
    } finally {
      setReplyBusyId(null);
    }
  }

  async function handleCreateVersion() {
    if (!orgId || !selectedSlug) return;
    const version = newVersion.trim();
    if (!version) {
      setVersionError("Enter a version number for the new draft, for example 1.2.0.");
      return;
    }
    setVersionBusy(true);
    setVersionError(null);
    setVersionSuccess(null);
    try {
      const created = await createAgentVersion(orgId, selectedSlug, version);
      setVersionSuccess(
        `Created draft version ${created.version || version}. Edit it in the agent editor next.`,
      );
      setNewVersion("");
      await loadAgentThread(orgId, selectedSlug);
    } catch (error) {
      setVersionError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No version was created.`
          : problemMessage(error),
      );
    } finally {
      setVersionBusy(false);
    }
  }

  async function handleAppeal(strike: AgentStrikeItem) {
    if (!orgId) return;
    const body = (appealDrafts[strike.id] ?? "").trim();
    if (!body) {
      setAppealErrors((previous) => ({
        ...previous,
        [strike.id]: "Write your appeal before submitting.",
      }));
      return;
    }
    setAppealBusyId(strike.id);
    setAppealErrors((previous) => ({ ...previous, [strike.id]: "" }));
    try {
      await submitStrikeAppeal(orgId, strike.id, body);
      setAppealDone((previous) => ({ ...previous, [strike.id]: true }));
    } catch (error) {
      setAppealErrors((previous) => ({
        ...previous,
        [strike.id]: isUnavailableError(error)
          ? `${problemMessage(error)} Your appeal was not submitted.`
          : problemMessage(error),
      }));
    } finally {
      setAppealBusyId(null);
    }
  }

  if (!orgChecked) {
    return (
      <>
        <h1>Submissions</h1>
        <p role="status">Loading submissions…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Submissions"
        description="Select or create an organization first. No organization is stored in this browser yet, so versions, review decisions, and strikes cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  const latestDecision = decisions.length > 0 ? decisions[decisions.length - 1] : null;
  const needsChanges =
    latestDecision?.decision === "changes_requested";
  /* Client-side empty-version message renders inline on the field;
     server refusals still use the banner in the form. */
  const newVersionFieldError = versionError?.startsWith(
    "Enter a version number",
  )
    ? versionError
    : undefined;

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Submissions</h1>
          <p>
            Versions, reviewer decisions, and strikes for an agent in this
            organization. Decision messages use plain language; internal
            reviewer notes are never shown here.
          </p>
        </div>
      </div>

      <section className="panel" aria-labelledby="submissions-agent-title">
        <h2 id="submissions-agent-title">Agent</h2>

        {agentsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Agent service not connected yet</p>
            <p>{agentsUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadAgents(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {agentsError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Agents could not be loaded</p>
            <p>{agentsError}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadAgents(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {agentsLoading ? <p role="status">Loading agents…</p> : null}

        <Select
          id="submissions-agent"
          label="Agent"
          hint={
            agents.length > 0
              ? "Choose an agent to see its versions, review decisions, and strikes."
              : "No agents listed for this organization yet."
          }
          value={selectedSlug}
          disabled={agentsLoading || agents.length === 0}
          onChange={(event) => setSelectedSlug(event.target.value)}
        >
          <option value="">Select an agent</option>
          {agents.map((agent) => (
            <option key={agent.slug} value={agent.slug}>
              {agent.name} ({agent.slug})
            </option>
          ))}
        </Select>
      </section>

      {selectedSlug ? (
        <>
          <section className="panel" aria-labelledby="submissions-versions-title">
            <h2 id="submissions-versions-title">
              Versions of <code>{selectedSlug}</code>
            </h2>

            {detailUnavailable ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">Version service not connected yet</p>
                <p>{detailUnavailable}</p>
                <Button
                  type="button"
                  variant="secondary"
                  size="large"
                  onClick={() => void loadAgentThread(orgId, selectedSlug)}
                >
                  Try again
                </Button>
              </div>
            ) : null}

            {detailError ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">Versions could not be loaded</p>
                <p>{detailError}</p>
                <Button
                  type="button"
                  variant="secondary"
                  size="large"
                  onClick={() =>
                    void loadAgentThread(orgId, selectedSlug)
                  }
                >
                  Try again
                </Button>
              </div>
            ) : null}

            {detailLoading ? <p role="status">Loading versions…</p> : null}

            {agentDetail && !detailLoading ? (
              agentDetail.versions.length === 0 ? (
                <p className="field-note">No versions yet for this agent.</p>
              ) : (
                <ul className="release-key-list">
                  {agentDetail.versions.map((version) => (
                    <li
                      key={version.version}
                      className="release-key-row"
                    >
                      <div className="release-key-main">
                        <span>
                          Version <strong>{version.version}</strong>{" "}
                          <Badge tone={toneForState(version.state)}>
                            {stateLabel(version.state)}
                          </Badge>
                        </span>
                        <div className="release-key-meta">
                          <span>Updated {formatDateTime(version.updatedAt)}</span>
                          {version.contentHash ? (
                            <span>
                              {" "}
                              · Content hash{" "}
                              <code className="release-hash">
                                {shortHash(version.contentHash)}
                              </code>
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )
            ) : null}
          </section>

          <section className="panel" aria-labelledby="submissions-decisions-title">
            <h2 id="submissions-decisions-title">Review decisions</h2>

            {decisionsUnavailable ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">Review service not connected yet</p>
                <p>{decisionsUnavailable}</p>
                <Button
                  type="button"
                  variant="secondary"
                  size="large"
                  onClick={() => void loadAgentThread(orgId, selectedSlug)}
                >
                  Try again
                </Button>
              </div>
            ) : null}

            {decisionsError ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">Review decisions could not be loaded</p>
                <p>{decisionsError}</p>
                <Button
                  type="button"
                  variant="secondary"
                  size="large"
                  onClick={() =>
                    void loadAgentThread(orgId, selectedSlug)
                  }
                >
                  Try again
                </Button>
              </div>
            ) : null}

            {replyError ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">Reply was not sent</p>
                <p>{replyError}</p>
              </div>
            ) : null}
            {replySuccess ? (
              <p className="notice notice-success" role="status">
                {replySuccess}
              </p>
            ) : null}

            {decisionsLoading ? (
              <p role="status">Loading review decisions…</p>
            ) : null}

            {!decisionsLoading &&
            !decisionsUnavailable &&
            !decisionsError &&
            decisions.length === 0 ? (
              <p className="field-note">
                No review decisions yet for this agent. Submitted versions
                waiting for review appear here once a reviewer records a
                decision.
              </p>
            ) : null}

            {decisions.length > 0 ? (
              <ul className="release-key-list">
                {decisions.map((decision) => (
                  <li key={decision.id} className="release-key-row">
                    <div className="release-key-main">
                      <p>
                        <Badge tone={toneForState(decision.decision)}>
                          {decisionLabel(decision.decision)}
                        </Badge>{" "}
                        {decision.version ? (
                          <span>version {decision.version} · </span>
                        ) : null}
                        <span>{formatDateTime(decision.createdAt)}</span>
                        {decision.requiresReapproval ? (
                          <span> · requires re-approval</span>
                        ) : null}
                      </p>
                      {decision.publicMessage ? (
                        <p>{decision.publicMessage}</p>
                      ) : (
                        <p className="field-note">
                          No public message was included with this decision.
                        </p>
                      )}

                      {(decision.messages ?? []).length > 0 ? (
                        <ul className="field-issues">
                          {(decision.messages ?? []).map((message, index) => (
                            <li
                              key={
                                message.id ??
                                `${message.createdAt ?? "msg"}-${index}`
                              }
                            >
                              {message.body ?? "(empty message)"}
                              <span className="field-note">
                                {" "}
                                — {message.authorRole ?? "reviewer"}
                                {message.createdAt
                                  ? `, ${formatDateTime(message.createdAt)}`
                                  : ""}
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : null}

                      <form
                        className="form-stack"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void handleReply(decision);
                        }}
                        noValidate
                      >
                        <TextArea
                          id={`reply-${decision.id}`}
                          label="Reply to reviewer"
                          rows={3}
                          value={replyDrafts[decision.id] ?? ""}
                          onChange={(event) =>
                            setReplyDrafts((previous) => ({
                              ...previous,
                              [decision.id]: event.target.value,
                            }))
                          }
                        />
                        <div className="release-actions-row">
                          <Button
                            type="submit"
                            size="large"
                            loading={replyBusyId === decision.id}
                            disabled={
                              replyBusyId === decision.id ||
                              !(replyDrafts[decision.id] ?? "").trim()
                            }
                          >
                            Send reply
                          </Button>
                        </div>
                      </form>
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}

            {needsChanges ? (
              <div className="notice notice-success" role="status">
                <p className="banner-title">Changes requested</p>
                <p>
                  The latest decision asks for changes. Create a new version
                  below, edit it, and submit it for review again — published
                  versions never change in place.
                </p>
                <form
                  className="form-stack"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleCreateVersion();
                  }}
                  noValidate
                >
                  <TextField
                    id="submissions-new-version"
                    label="New version"
                    required
                    hint="For example 1.2.0. This creates a new draft version for this agent."
                    value={newVersion}
                    error={newVersionFieldError}
                    onChange={(event) => setNewVersion(event.target.value)}
                  />
                  {versionError && !newVersionFieldError ? (
                    <div className="banner banner-danger" role="alert">
                      <p className="banner-title">Version was not created</p>
                      <p>{versionError}</p>
                    </div>
                  ) : null}
                  {versionSuccess ? (
                    <p className="notice notice-success" role="status">
                      {versionSuccess}{" "}
                      <a href={`/agents/${encodeURIComponent(selectedSlug)}`}>
                        Open the agent editor
                      </a>
                    </p>
                  ) : null}
                  <div className="release-actions-row">
                    <Button
                      type="submit"
                      size="large"
                      loading={versionBusy}
                      disabled={versionBusy || !newVersion.trim()}
                    >
                      Create new version
                    </Button>
                  </div>
                </form>
              </div>
            ) : null}
          </section>

          <section className="panel" aria-labelledby="submissions-strikes-title">
            <h2 id="submissions-strikes-title">
              Strikes for <code>{selectedSlug}</code>
            </h2>

            {strikesState === "loading" ? (
              <p role="status">Loading strikes…</p>
            ) : strikesState === "unavailable" ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">Strike service not connected yet</p>
                <p>
                  {strikesMessage ?? "Strikes could not be loaded."} This is
                  not a confirmation that there are no strikes.
                </p>
              </div>
            ) : strikesState === "error" ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">Strikes could not be loaded</p>
                <p>{strikesMessage}</p>
              </div>
            ) : null}

            {strikesState === "ok" && strikes.length === 0 ? (
              <p className="field-note">No strikes for this agent.</p>
            ) : null}

            {strikes.length > 0 ? (
              <ul className="release-key-list">
                {strikes.map((strike) => (
                  <li key={strike.id} className="release-key-row">
                    <div className="release-key-main">
                      <p>
                        <Badge tone="danger">Strike</Badge>{" "}
                        <span>{formatDateTime(strike.createdAt)}</span>
                      </p>
                      <p>{strike.reason ?? "No reason was included."}</p>

                      {appealDone[strike.id] ? (
                        <p className="notice notice-success" role="status">
                          Appeal submitted. A reviewer other than the one who
                          issued this strike will decide it.
                        </p>
                      ) : (
                        <form
                          className="form-stack"
                          onSubmit={(event) => {
                            event.preventDefault();
                            void handleAppeal(strike);
                          }}
                          noValidate
                        >
                          <TextArea
                            id={`appeal-${strike.id}`}
                            label="Appeal this strike"
                            rows={3}
                            hint="Explain why this strike should be overturned. A different reviewer decides."
                            value={appealDrafts[strike.id] ?? ""}
                            error={appealErrors[strike.id] || undefined}
                            onChange={(event) =>
                              setAppealDrafts((previous) => ({
                                ...previous,
                                [strike.id]: event.target.value,
                              }))
                            }
                          />
                          <div className="release-actions-row">
                            <Button
                              type="submit"
                              size="large"
                              loading={appealBusyId === strike.id}
                              disabled={
                                appealBusyId === strike.id ||
                                !(appealDrafts[strike.id] ?? "").trim()
                              }
                            >
                              Submit appeal
                            </Button>
                          </div>
                        </form>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        </>
      ) : null}
    </>
  );
}
