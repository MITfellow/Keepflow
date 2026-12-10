"use client";

/**
 * /build/webhooks (Portal D11): webhook endpoints for your organization.
 *
 * Contract: GET/POST /dev/v1/organizations/:orgId/webhooks,
 * DELETE .../webhooks/:endpointId, POST .../webhooks/:endpointId/test.
 * The signing secret is returned once at creation and is never listed
 * again — it is shown in a one-time banner with copy support, and can
 * be dismissed (which removes it from this page) once saved.
 */

import { useEffect, useRef, useState } from "react";
import { Badge, Button, TextField } from "@agentstore/ui";
import {
  DevApiError,
  isUnavailableError,
  newIdempotencyKey,
  problemMessage,
  readStoredOrgId,
  type ProblemField,
} from "@/lib/devApi";
import {
  createWebhook,
  deleteWebhook,
  listWebhooks,
  testWebhook,
  type WebhookEndpoint,
} from "@/lib/engagementApi";
import { EmptyState } from "@/components/EmptyState";

function formatDateTime(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function parseEvents(value: string): string[] {
  const seen = new Set<string>();
  const events: string[] = [];
  for (const part of value.split(",")) {
    const trimmed = part.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      events.push(trimmed);
    }
  }
  return events;
}

function failureLabel(endpoint: WebhookEndpoint): string {
  if (typeof endpoint.failureCount === "number") {
    return `${endpoint.failureCount} recorded failure${endpoint.failureCount === 1 ? "" : "s"}`;
  }
  return "Failure count not reported";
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

export default function WebhooksPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  const [endpoints, setEndpoints] = useState<WebhookEndpoint[]>([]);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadErrorCode, setLoadErrorCode] = useState<string | null>(null);

  const [url, setUrl] = useState("");
  const [eventsInput, setEventsInput] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createErrorCode, setCreateErrorCode] = useState<string | null>(null);
  const [createErrorFields, setCreateErrorFields] = useState<ProblemField[]>([]);
  const createIdempotencyKey = useRef(newIdempotencyKey());

  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [secretCopied, setSecretCopied] = useState<string | null>(null);

  const [testResults, setTestResults] = useState<Record<string, string>>({});
  const [testBusyId, setTestBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleteBusyId, setDeleteBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  async function loadEndpoints(id: string) {
    setLoading(true);
    setUnavailable(null);
    setLoadError(null);
    setLoadErrorCode(null);
    try {
      const result = await listWebhooks(id);
      setEndpoints(result.items);
    } catch (error) {
      setEndpoints([]);
      if (error instanceof DevApiError) setLoadErrorCode(error.code);
      if (isUnavailableError(error)) {
        setUnavailable(
          `${problemMessage(error)} Webhook endpoints could not be loaded — this is not an empty list.`,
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
      void loadEndpoints(stored);
    }
    // Mount-only org read, mirroring /build/evals.
  }, []);

  async function submitCreate(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId) return;
    setCreateError(null);
    setCreateErrorCode(null);
    setCreateErrorFields([]);
    setCreatedSecret(null);
    setCreatedUrl(null);
    setSecretCopied(null);
    setActionError(null);

    const trimmedUrl = url.trim();
    const events = parseEvents(eventsInput);
    if (!trimmedUrl) {
      setCreateError("Give the endpoint a URL first.");
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmedUrl);
    } catch {
      setCreateError("That URL does not look valid. Use a full public https URL.");
      return;
    }
    if (parsed.protocol !== "https:") {
      setCreateError("Use a public https only endpoint — this URL must start with https://.");
      return;
    }
    // Blank events mean "all events" on the service; any names entered
    // are sent as the subscription list.

    setCreateBusy(true);
    try {
      const created = await createWebhook(
        orgId,
        { url: trimmedUrl, events },
        createIdempotencyKey.current,
      );
      createIdempotencyKey.current = newIdempotencyKey();
      setUrl("");
      setEventsInput("");
      setCreatedUrl(created.endpoint.url ?? trimmedUrl);
      setCreatedSecret(created.secret ?? null);
      setEndpoints((prev) =>
        created.endpoint.id
          ? [created.endpoint, ...prev.filter((e) => e.id !== created.endpoint.id)]
          : prev,
      );
      void loadEndpoints(orgId);
    } catch (error) {
      if (error instanceof DevApiError) {
        setCreateErrorCode(error.code);
        setCreateErrorFields(error.fields);
      }
      setCreateError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No endpoint was created.`
          : problemMessage(error),
      );
    } finally {
      setCreateBusy(false);
    }
  }

  async function copySecret() {
    if (!createdSecret) return;
    try {
      await navigator.clipboard.writeText(createdSecret);
      setSecretCopied("Secret copied.");
    } catch {
      setSecretCopied("Copy did not work in this browser — select the secret text and copy it manually.");
    }
  }

  async function handleTest(endpoint: WebhookEndpoint) {
    if (!orgId) return;
    setActionError(null);
    setTestBusyId(endpoint.id);
    setTestResults((prev) => ({ ...prev, [endpoint.id]: "" }));
    try {
      const result = await testWebhook(orgId, endpoint.id);
      const parts: string[] = [];
      if (result.status) parts.push(`Status ${result.status}`);
      if (typeof result.statusCode === "number") parts.push(`HTTP ${result.statusCode}`);
      if (typeof result.delivered === "boolean") {
        parts.push(result.delivered ? "Delivered" : "Not delivered");
      } else if (typeof result.ok === "boolean") {
        parts.push(result.ok ? "Accepted" : "Not accepted");
      }
      if (typeof result.attempts === "number") {
        parts.push(`Attempts ${result.attempts}`);
      }
      if (result.error) parts.push(result.error);
      setTestResults((prev) => ({
        ...prev,
        [endpoint.id]:
          parts.length > 0
            ? `Test delivery for ${endpoint.url ?? "this endpoint"}: ${parts.join(" · ")}.`
            : `Test delivery sent for ${endpoint.url ?? "this endpoint"}. The service did not report a delivery status.`,
      }));
      void loadEndpoints(orgId);
    } catch (error) {
      setTestResults((prev) => ({
        ...prev,
        [endpoint.id]: isUnavailableError(error)
          ? `${problemMessage(error)} No test delivery was sent.`
          : `${problemMessage(error)} No test result was recorded.`,
      }));
    } finally {
      setTestBusyId(null);
    }
  }

  async function handleDelete(endpoint: WebhookEndpoint) {
    if (!orgId) return;
    setActionError(null);
    setDeleteBusyId(endpoint.id);
    try {
      await deleteWebhook(orgId, endpoint.id);
      setEndpoints((prev) => prev.filter((e) => e.id !== endpoint.id));
      setConfirmDeleteId(null);
      void loadEndpoints(orgId);
    } catch (error) {
      setActionError(
        isUnavailableError(error)
          ? `${problemMessage(error)} The endpoint was not deleted.`
          : `${problemMessage(error)} The endpoint was not deleted.`,
      );
    } finally {
      setDeleteBusyId(null);
    }
  }

  if (!orgChecked) {
    return (
      <>
        <h1>Webhooks</h1>
        <p role="status">Loading webhooks…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Webhooks"
        description="Select or create an organization first. No organization is stored in this browser yet, so webhook endpoints cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Webhooks</h1>
          <p>
            Endpoints that receive signed notifications about your agents.
            Endpoints must be public https only — private or local addresses
            are refused by the service.
          </p>
        </div>
      </div>

      {createdSecret ? (
        <div className="banner engagement-secret-banner" role="alert">
          <p className="banner-title">Copy your signing secret now — it is shown only once</p>
          <p>
            This secret signs webhook deliveries for{" "}
            {createdUrl ? <code>{createdUrl}</code> : "the new endpoint"}. Save
            it in your secret store now. It will not be shown again, and it is
            not listed with your endpoints.
          </p>
          <code className="record-block">{createdSecret}</code>
          <div className="release-actions-row">
            <Button type="button" variant="secondary" size="large" onClick={() => void copySecret()}>
              Copy secret
            </Button>
            <Button
              type="button"
              size="large"
              onClick={() => {
                setCreatedSecret(null);
                setCreatedUrl(null);
                setSecretCopied(null);
              }}
            >
              I have saved the secret
            </Button>
          </div>
          {secretCopied ? <p role="status">{secretCopied}</p> : null}
        </div>
      ) : null}

      <section className="panel" aria-labelledby="webhooks-create-title">
        <h2 id="webhooks-create-title">Add endpoint</h2>
        <p>
          Public https only. The endpoint receives signed notifications for the
          events you list; verify the signature with the secret shown once at
          creation.
        </p>

        {createError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Endpoint was not created</p>
            <p>{createError}</p>
            {renderFieldIssues(createErrorFields)}
            {createErrorCode ? (
              <p className="field-note">Server code: <code>{createErrorCode}</code>.</p>
            ) : null}
          </div>
        ) : null}

        <form className="form-stack" onSubmit={submitCreate} noValidate>
          <TextField
            id="webhook-url"
            label="Endpoint URL"
            required
            type="url"
            inputMode="url"
            placeholder="https://example.com/webhooks/agentstore"
            value={url}
            hint="Public https only. Private, local, or http addresses are refused."
            onChange={(event) => setUrl(event.target.value)}
          />
          <TextField
            id="webhook-events"
            label="Events (optional)"
            placeholder="version.published, release.published"
            value={eventsInput}
            hint="Separate event names with commas. Available now: version.published, version.suspended, release.published. Leave blank to receive all events."
            onChange={(event) => setEventsInput(event.target.value)}
          />
          <div className="release-actions-row">
            <Button type="submit" size="large" loading={createBusy} disabled={createBusy}>
              Create endpoint
            </Button>
          </div>
        </form>
      </section>

      <section className="panel" aria-labelledby="webhooks-list-title">
        <h2 id="webhooks-list-title">Endpoints</h2>

        {unavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Webhook service not connected yet</p>
            <p>{unavailable}</p>
            <Button type="button" variant="secondary" size="large" onClick={() => void loadEndpoints(orgId)}>
              Try again
            </Button>
          </div>
        ) : null}

        {loadError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Endpoints could not be loaded</p>
            <p>{loadError}</p>
            {loadErrorCode ? (
              <p className="field-note">Server code: <code>{loadErrorCode}</code>.</p>
            ) : null}
            <Button type="button" variant="secondary" size="large" onClick={() => void loadEndpoints(orgId)}>
              Try again
            </Button>
          </div>
        ) : null}

        {actionError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Action did not complete</p>
            <p>{actionError}</p>
          </div>
        ) : null}

        {loading ? <p role="status">Loading webhook endpoints…</p> : null}

        {!loading && !unavailable && !loadError && endpoints.length === 0 ? (
          <p className="field-note">
            No webhook endpoints yet. Add your first endpoint above.
          </p>
        ) : null}

        {endpoints.length > 0 ? (
          <ul className="engagement-webhook-list">
            {endpoints.map((endpoint) => {
              const confirming = confirmDeleteId === endpoint.id;
              const testResult = testResults[endpoint.id] ?? "";
              return (
                <li key={endpoint.id} className="engagement-webhook">
                  <div className="engagement-webhook-main">
                    <p className="engagement-webhook-url">
                      <code className="ui-truncate" title={endpoint.url ?? undefined}>{endpoint.url ?? "—"}</code>
                    </p>
                    <p className="engagement-review-meta">
                      {typeof endpoint.enabled === "boolean" ? (
                        endpoint.enabled ? (
                          <Badge tone="success">Enabled</Badge>
                        ) : (
                          <Badge tone="neutral">Disabled</Badge>
                        )
                      ) : (
                        <Badge tone="neutral">Enabled state not reported</Badge>
                      )}
                      <span>{failureLabel(endpoint)}</span>
                      {endpoint.createdAt ? (
                        <span>Created {formatDateTime(endpoint.createdAt)}</span>
                      ) : null}
                    </p>
                    {endpoint.events.length > 0 ? (
                      <ul className="chip-list" aria-label={`Events for ${endpoint.url ?? "endpoint"}`}>
                        {endpoint.events.map((eventName) => (
                          <li key={eventName} className="studio-scope-chip">{eventName}</li>
                        ))}
                      </ul>
                    ) : (
                      <p className="field-note">All events (no event filter).</p>
                    )}
                    {endpoint.lastError ? (
                      <p className="field-note">Last error: {endpoint.lastError}</p>
                    ) : null}
                    {testResult ? <p role="status">{testResult}</p> : null}

                    {confirming ? (
                      <div className="release-inline-confirm">
                        <p>
                          Delete this webhook endpoint? Signed notifications to{" "}
                          <code>{endpoint.url ?? "this endpoint"}</code> will stop.
                          This cannot be undone here.
                        </p>
                        <div className="release-actions-row">
                          <Button
                            type="button"
                            variant="danger"
                            size="large"
                            loading={deleteBusyId === endpoint.id}
                            disabled={deleteBusyId === endpoint.id}
                            onClick={() => void handleDelete(endpoint)}
                          >
                            Delete endpoint
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            size="large"
                            disabled={deleteBusyId === endpoint.id}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Cancel
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {!confirming ? (
                    <div className="engagement-webhook-actions">
                      <Button
                        type="button"
                        variant="secondary"
                        size="large"
                        loading={testBusyId === endpoint.id}
                        disabled={testBusyId === endpoint.id}
                        aria-label={`Send test delivery to ${endpoint.url ?? endpoint.id}`}
                        onClick={() => void handleTest(endpoint)}
                      >
                        Send test delivery
                      </Button>
                      <Button
                        type="button"
                        variant="secondary"
                        size="large"
                        aria-label={`Delete endpoint ${endpoint.url ?? endpoint.id}`}
                        onClick={() => setConfirmDeleteId(endpoint.id)}
                      >
                        Delete endpoint
                      </Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </section>
    </>
  );
}
