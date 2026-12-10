"use client";

/**
 * /reviews (Portal D11): consumer reviews of your published agents.
 *
 * Contract: GET /v1/agents/:slug/reviews (public list) and
 * POST /dev/v1/reviews/:reviewId/response { body } (org write, one
 * response per review). A 409 means the review already has a publisher
 * response — the page says so verbatim and reloads to show it.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Button, Select, TextArea } from "@agentstore/ui";
import {
  DevApiError,
  isUnavailableError,
  listOrgAgents,
  newIdempotencyKey,
  problemMessage,
  readStoredOrgId,
  type OrgAgentSummary,
  type ProblemField,
} from "@/lib/devApi";
import {
  listAgentReviews,
  respondToReview,
  type AgentReviewItem,
} from "@/lib/engagementApi";
import { EmptyState } from "@/components/EmptyState";

function formatDateTime(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function starsText(stars?: number): string {
  if (typeof stars !== "number" || !Number.isFinite(stars)) return "No rating";
  const rounded = Math.max(0, Math.min(5, Math.round(stars)));
  return `${"★".repeat(rounded)}${"☆".repeat(5 - rounded)} ${stars} out of 5 stars`;
}

function renderFieldIssues(fields: ProblemField[]) {
  if (fields.length === 0) return null;
  return (
    <ul className="field-issues">
      {fields.map((field, index) => (
        <li key={`${field.path}-${index}`}>
          {field.path ? <code>{field.path}</code> : null}
          {field.path ? ": " : null}
          {field.message ?? field.issue ?? "Check this field and try again."}
        </li>
      ))}
    </ul>
  );
}

export default function ReviewsPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  const [agents, setAgents] = useState<OrgAgentSummary[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsUnavailable, setAgentsUnavailable] = useState<string | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [selectedSlug, setSelectedSlug] = useState("");

  const [reviews, setReviews] = useState<AgentReviewItem[]>([]);
  const [reviewsLoading, setReviewsLoading] = useState(false);
  const [reviewsUnavailable, setReviewsUnavailable] = useState<string | null>(null);
  const [reviewsError, setReviewsError] = useState<string | null>(null);
  const [reviewsErrorCode, setReviewsErrorCode] = useState<string | null>(null);

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [responseErrors, setResponseErrors] = useState<Record<string, string>>({});
  const [responseErrorCodes, setResponseErrorCodes] = useState<Record<string, string>>({});
  const [responseErrorFields, setResponseErrorFields] = useState<Record<string, ProblemField[]>>({});
  const [responseSuccesses, setResponseSuccesses] = useState<Record<string, string>>({});
  const responseKeys = useRef<Record<string, string>>({});

  const loadReviews = useCallback(async (slug: string) => {
    if (!slug) {
      setReviews([]);
      return;
    }
    setReviewsLoading(true);
    setReviewsUnavailable(null);
    setReviewsError(null);
    setReviewsErrorCode(null);
    try {
      const result = await listAgentReviews(slug, "newest");
      setReviews(result.items);
    } catch (error) {
      setReviews([]);
      if (error instanceof DevApiError) setReviewsErrorCode(error.code);
      if (isUnavailableError(error)) {
        setReviewsUnavailable(
          `${problemMessage(error)} Reviews could not be loaded — this is not a review that there are none.`,
        );
      } else {
        setReviewsError(problemMessage(error));
      }
    } finally {
      setReviewsLoading(false);
    }
  }, []);

  const loadAgents = useCallback(async (id: string) => {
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
        void loadReviews(firstSlug);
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
  }, [loadReviews]);

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void loadAgents(stored);
    }
    // Mount-only org read, mirroring /build/evals.
  }, [loadAgents]);

  function onSelectAgent(slug: string) {
    setSelectedSlug(slug);
    setReviews([]);
    setReviewsUnavailable(null);
    setReviewsError(null);
    setDrafts({});
    setResponseErrors({});
    setResponseErrorCodes({});
    setResponseErrorFields({});
    setResponseSuccesses({});
    responseKeys.current = {};
    void loadReviews(slug);
  }

  async function submitResponse(event: React.FormEvent, review: AgentReviewItem) {
    event.preventDefault();
    const body = (drafts[review.id] ?? "").trim();
    setResponseErrors((prev) => ({ ...prev, [review.id]: "" }));
    setResponseSuccesses((prev) => ({ ...prev, [review.id]: "" }));
    if (!body) {
      setResponseErrors((prev) => ({
        ...prev,
        [review.id]: "Write a response first, then send it.",
      }));
      return;
    }
    if (!responseKeys.current[review.id]) {
      responseKeys.current[review.id] = newIdempotencyKey();
    }
    setBusyId(review.id);
    try {
      await respondToReview(review.id, body, responseKeys.current[review.id]);
      delete responseKeys.current[review.id];
      setDrafts((prev) => ({ ...prev, [review.id]: "" }));
      setResponseSuccesses((prev) => ({
        ...prev,
        [review.id]: "Response sent. It now appears with this review.",
      }));
      void loadReviews(selectedSlug);
    } catch (error) {
      const isConflict =
        error instanceof DevApiError &&
        (error.status === 409 ||
          error.code.toLowerCase().includes("already") ||
          error.code.toLowerCase().includes("response_exists") ||
          error.code.toLowerCase().includes("conflict"));
      if (error instanceof DevApiError) {
        setResponseErrorCodes((prev) => ({ ...prev, [review.id]: error.code }));
        setResponseErrorFields((prev) => ({ ...prev, [review.id]: error.fields }));
      }
      setResponseErrors((prev) => ({
        ...prev,
        [review.id]: isConflict
          ? `${problemMessage(error)} This review already has a publisher response, so this response was not saved.`
          : isUnavailableError(error)
            ? `${problemMessage(error)} Your response was not sent.`
            : problemMessage(error),
      }));
      if (isConflict) {
        void loadReviews(selectedSlug);
      }
    } finally {
      setBusyId(null);
    }
  }

  if (!orgChecked) {
    return (
      <>
        <h1>Reviews</h1>
        <p role="status">Loading reviews…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Reviews"
        description="Select or create an organization first. No organization is stored in this browser yet, so your agents and their reviews cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Reviews</h1>
          <p>
            Reviews people left for your published agents. You can respond once
            to each review; your response appears with the review.
          </p>
        </div>
      </div>

      <section className="panel" aria-labelledby="reviews-agent-title">
        <h2 id="reviews-agent-title">Agent</h2>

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
              No agents yet. Create an agent first, then come back to read its
              reviews.
            </p>
            <p>
              <a className="button button-primary" href="/agents/new">New agent</a>
            </p>
          </>
        ) : null}

        {agents.length > 0 ? (
          <div className="form-stack">
            <Select
              id="reviews-agent"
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

      <section className="panel" aria-labelledby="reviews-list-title">
        <h2 id="reviews-list-title">
          {selectedSlug ? <>Reviews for <code>{selectedSlug}</code></> : "Reviews"}
        </h2>

        {reviewsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Review service not connected yet</p>
            <p>{reviewsUnavailable}</p>
            <Button type="button" variant="secondary" size="large" onClick={() => void loadReviews(selectedSlug)}>
              Try again
            </Button>
          </div>
        ) : null}

        {reviewsError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Reviews could not be loaded</p>
            <p>{reviewsError}</p>
            {reviewsErrorCode ? (
              <p className="field-note">Server code: <code>{reviewsErrorCode}</code>.</p>
            ) : null}
            <Button type="button" variant="secondary" size="large" onClick={() => void loadReviews(selectedSlug)}>
              Try again
            </Button>
          </div>
        ) : null}

        {reviewsLoading ? <p role="status">Loading reviews…</p> : null}

        {!reviewsLoading && !reviewsUnavailable && !reviewsError && selectedSlug && reviews.length === 0 ? (
          <p className="field-note">
            No reviews yet for this agent. Reviews will appear here once people
            rate it in the store.
          </p>
        ) : null}

        {!selectedSlug && !agentsLoading ? (
          <p className="field-note">Select an agent above to see its reviews.</p>
        ) : null}

        {reviews.length > 0 ? (
          <ul className="engagement-review-list">
            {reviews.map((review) => {
              const draft = drafts[review.id] ?? "";
              const error = responseErrors[review.id] ?? "";
              const success = responseSuccesses[review.id] ?? "";
              const hasResponse = Boolean(review.publisherResponse && review.publisherResponse.trim().length > 0);
              return (
                <li key={review.id} className="engagement-review">
                  <p className="engagement-review-meta">
                    <span aria-hidden="true">{starsText(review.stars).split(" ").slice(0, 1).join(" ")}</span>
                    <span> {typeof review.stars === "number" ? `${review.stars} out of 5 stars` : "No rating"}</span>
                    {" · "}
                    <strong>{review.authorName ?? "Anonymous"}</strong>
                    {" · "}
                    {formatDateTime(review.createdAt)}
                  </p>
                  {review.title ? <h3>{review.title}</h3> : null}
                  <p>{review.body ?? "—"}</p>
                  <p className="engagement-review-meta">
                    {review.verifiedRun ? <Badge tone="success">Verified run</Badge> : null}
                    {typeof review.helpfulCount === "number" ? (
                      <span>Helpful · {review.helpfulCount}</span>
                    ) : null}
                  </p>

                  {hasResponse ? (
                    <div className="engagement-publisher-response">
                      <p className="engagement-review-meta"><strong>Response from the publisher (you)</strong></p>
                      <p>{review.publisherResponse}</p>
                    </div>
                  ) : (
                    <>
                      {success ? (
                        <p className="notice notice-success" role="status">{success}</p>
                      ) : null}
                      {error ? (
                        <div className="banner banner-danger" role="alert">
                          <p className="banner-title">Response was not sent</p>
                          <p>{error}</p>
                          {renderFieldIssues(responseErrorFields[review.id] ?? [])}
                          {responseErrorCodes[review.id] ? (
                            <p className="field-note">Server code: <code>{responseErrorCodes[review.id]}</code>.</p>
                          ) : null}
                        </div>
                      ) : null}
                      <form onSubmit={(event) => void submitResponse(event, review)} noValidate>
                        <TextArea
                          id={`review-response-${review.id}`}
                          label={`Respond to ${review.authorName ?? "this review"}`}
                          required
                          rows={3}
                          value={draft}
                          hint="One response per review. Your response appears with the review in the store."
                          onChange={(event) =>
                            setDrafts((prev) => ({ ...prev, [review.id]: event.target.value }))
                          }
                        />
                        <div className="release-actions-row">
                          <Button type="submit" size="large" loading={busyId === review.id} disabled={busyId === review.id}>
                            Send response
                          </Button>
                        </div>
                      </form>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
      </section>
    </>
  );
}
