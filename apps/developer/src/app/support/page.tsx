"use client";

/**
 * /support (Portal D11): organization support threads.
 *
 * Contract: GET /dev/v1/organizations/:orgId/support/threads and
 * .../threads/:threadId/messages; POST .../messages { body }.
 * Server refusals (including publisher-role errors) are shown verbatim
 * via problemMessage; a 404/501/503/network failure is shown as
 * "not connected yet", never as an empty inbox.
 */

import { useEffect, useRef, useState } from "react";
import { Badge, Button, TextArea } from "@agentstore/ui";
import type { StatusTone } from "@agentstore/ui";
import {
  DevApiError,
  isUnavailableError,
  newIdempotencyKey,
  problemMessage,
  readStoredOrgId,
  type ProblemField,
} from "@/lib/devApi";
import {
  listSupportThreads,
  listThreadMessages,
  postThreadMessage,
  type SupportThread,
  type SupportThreadMessage,
} from "@/lib/engagementApi";
import { EmptyState } from "@/components/EmptyState";

function formatDateTime(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function statusLabel(status?: string | null): string {
  if (!status) return "—";
  const spaced = status.replace(/[_-]+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function statusTone(status?: string | null): StatusTone {
  switch ((status ?? "").trim().toLowerCase()) {
    case "open":
    case "pending":
    case "in_progress":
    case "waiting":
      return "warning";
    case "closed":
    case "resolved":
    case "completed":
      return "success";
    case "rejected":
    case "failed":
      return "danger";
    default:
      return "neutral";
  }
}

function authorLabel(authorKind?: string): string {
  if (!authorKind) return "Unknown sender";
  const normalized = authorKind.trim().toLowerCase();
  if (normalized === "publisher") return "You (publisher)";
  if (normalized === "consumer" || normalized === "user" || normalized === "customer") {
    return "Customer";
  }
  if (normalized === "support" || normalized === "agent" || normalized === "team") {
    return "Support";
  }
  if (normalized === "system") return "System";
  return authorKind;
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

export default function SupportPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  const [threads, setThreads] = useState<SupportThread[]>([]);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [threadsUnavailable, setThreadsUnavailable] = useState<string | null>(null);
  const [threadsError, setThreadsError] = useState<string | null>(null);
  const [threadsErrorCode, setThreadsErrorCode] = useState<string | null>(null);

  const [selectedThreadId, setSelectedThreadId] = useState("");
  const [messages, setMessages] = useState<SupportThreadMessage[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesUnavailable, setMessagesUnavailable] = useState<string | null>(null);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [messagesErrorCode, setMessagesErrorCode] = useState<string | null>(null);

  const [replyBody, setReplyBody] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [replyErrorCode, setReplyErrorCode] = useState<string | null>(null);
  const [replyErrorFields, setReplyErrorFields] = useState<ProblemField[]>([]);
  const [replySuccess, setReplySuccess] = useState<string | null>(null);
  const replyIdempotencyKey = useRef(newIdempotencyKey());

  async function loadThreads(id: string) {
    setThreadsLoading(true);
    setThreadsUnavailable(null);
    setThreadsError(null);
    setThreadsErrorCode(null);
    try {
      const result = await listSupportThreads(id);
      setThreads(result.items);
    } catch (error) {
      setThreads([]);
      if (error instanceof DevApiError) setThreadsErrorCode(error.code);
      if (isUnavailableError(error)) {
        setThreadsUnavailable(
          `${problemMessage(error)} Support conversations could not be loaded — this is not an empty inbox.`,
        );
      } else {
        setThreadsError(problemMessage(error));
      }
    } finally {
      setThreadsLoading(false);
    }
  }

  async function loadMessages(id: string, threadId: string) {
    if (!threadId) {
      setMessages([]);
      return;
    }
    setMessagesLoading(true);
    setMessagesUnavailable(null);
    setMessagesError(null);
    setMessagesErrorCode(null);
    try {
      const result = await listThreadMessages(id, threadId);
      setMessages(result.items);
    } catch (error) {
      setMessages([]);
      if (error instanceof DevApiError) setMessagesErrorCode(error.code);
      if (isUnavailableError(error)) {
        setMessagesUnavailable(
          `${problemMessage(error)} Messages could not be loaded.`,
        );
      } else {
        setMessagesError(problemMessage(error));
      }
    } finally {
      setMessagesLoading(false);
    }
  }

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void loadThreads(stored);
    }
    // Mount-only org read, mirroring /build/evals.
  }, []);

  function selectThread(threadId: string) {
    setSelectedThreadId(threadId);
    setReplyError(null);
    setReplyErrorCode(null);
    setReplyErrorFields([]);
    setReplySuccess(null);
    setMessagesUnavailable(null);
    setMessagesError(null);
    replyIdempotencyKey.current = newIdempotencyKey();
    if (orgId && threadId) {
      void loadMessages(orgId, threadId);
    }
  }

  async function submitReply(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId || !selectedThreadId) return;
    setReplyError(null);
    setReplyErrorCode(null);
    setReplyErrorFields([]);
    setReplySuccess(null);
    const body = replyBody.trim();
    if (!body) {
      setReplyError("Write a reply first, then send it.");
      return;
    }
    setReplyBusy(true);
    try {
      await postThreadMessage(orgId, selectedThreadId, body, replyIdempotencyKey.current);
      setReplyBody("");
      replyIdempotencyKey.current = newIdempotencyKey();
      setReplySuccess("Reply sent.");
      void loadMessages(orgId, selectedThreadId);
    } catch (error) {
      if (error instanceof DevApiError) {
        setReplyErrorCode(error.code);
        setReplyErrorFields(error.fields);
      }
      setReplyError(
        isUnavailableError(error)
          ? `${problemMessage(error)} Your reply was not sent.`
          : problemMessage(error),
      );
    } finally {
      setReplyBusy(false);
    }
  }

  if (!orgChecked) {
    return (
      <>
        <h1>Support</h1>
        <p role="status">Loading support…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Support"
        description="Select or create an organization first. No organization is stored in this browser yet, so support conversations cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  const selectedThread = threads.find((thread) => thread.id === selectedThreadId);
  /* Client-side empty-reply message renders inline on the field
     (draft preserved); server refusals still use the banner above. */
  const replyFieldError = replyError?.startsWith("Write a reply first")
    ? replyError
    : undefined;

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Support</h1>
          <p>
            Conversations from people using your agents. Open a conversation to
            read its messages and reply as your organization.
          </p>
        </div>
      </div>

      <section className="panel" aria-labelledby="support-threads-title">
        <h2 id="support-threads-title">Conversations</h2>

        {threadsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Support service not connected yet</p>
            <p>{threadsUnavailable}</p>
            <Button type="button" variant="secondary" size="large" onClick={() => void loadThreads(orgId)}>
              Try again
            </Button>
          </div>
        ) : null}

        {threadsError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Support conversations could not be loaded</p>
            <p>{threadsError}</p>
            {threadsErrorCode ? (
              <p className="field-note">Server code: <code>{threadsErrorCode}</code>.</p>
            ) : null}
            <Button type="button" variant="secondary" size="large" onClick={() => void loadThreads(orgId)}>
              Try again
            </Button>
          </div>
        ) : null}

        {threadsLoading ? <p role="status">Loading support conversations…</p> : null}

        {!threadsLoading && !threadsUnavailable && !threadsError && threads.length === 0 ? (
          <p className="field-note">
            No support conversations yet. Conversations from people using your
            agents will appear here.
          </p>
        ) : null}

        {threads.length > 0 ? (
          <div className="engagement-table-wrap">
            <table className="engagement-table engagement-table--stack">
              <caption>Support conversations for your organization</caption>
              <thead>
                <tr>
                  <th scope="col">Subject</th>
                  <th scope="col">Agent</th>
                  <th scope="col">Status</th>
                  <th scope="col">Created</th>
                  <th scope="col">Conversation</th>
                </tr>
              </thead>
              <tbody>
                {threads.map((thread) => (
                  <tr key={thread.id} aria-current={thread.id === selectedThreadId ? "true" : undefined}>
                    <td data-label="Subject">{thread.subject ?? "—"}</td>
                    <td data-label="Agent">{thread.agentSlug ? <code>{thread.agentSlug}</code> : "—"}</td>
                    <td data-label="Status">
                      {thread.status ? (
                        <Badge tone={statusTone(thread.status)}>
                          {statusLabel(thread.status)}
                        </Badge>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td data-label="Created">{formatDateTime(thread.createdAt)}</td>
                    <td data-label="Conversation">
                      <Button
                        type="button"
                        variant="secondary"
                        size="large"
                        aria-label={`Open conversation ${thread.subject ?? thread.id}`}
                        aria-pressed={thread.id === selectedThreadId}
                        onClick={() => selectThread(thread.id)}
                      >
                        {thread.id === selectedThreadId ? "Open" : "Open conversation"}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>

      {selectedThread ? (
        <section className="panel" aria-labelledby="support-messages-title">
          <h2 id="support-messages-title">
            {selectedThread.subject ?? "Conversation"}
          </h2>
          <p className="field-note">
            {selectedThread.agentSlug ? <>Agent <code>{selectedThread.agentSlug}</code> · </> : null}
            {selectedThread.status ? (
              <Badge tone={statusTone(selectedThread.status)}>
                {statusLabel(selectedThread.status)}
              </Badge>
            ) : (
              "No status reported"
            )}{" "}
            · Created {formatDateTime(selectedThread.createdAt)}
          </p>

          {messagesUnavailable ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">Support service not connected yet</p>
              <p>{messagesUnavailable}</p>
              <Button type="button" variant="secondary" size="large" onClick={() => void loadMessages(orgId, selectedThread.id)}>
                Try again
              </Button>
            </div>
          ) : null}

          {messagesError ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">Messages could not be loaded</p>
              <p>{messagesError}</p>
              {messagesErrorCode ? (
                <p className="field-note">Server code: <code>{messagesErrorCode}</code>.</p>
              ) : null}
              <Button type="button" variant="secondary" size="large" onClick={() => void loadMessages(orgId, selectedThread.id)}>
                Try again
              </Button>
            </div>
          ) : null}

          {messagesLoading ? <p role="status">Loading messages…</p> : null}

          {!messagesLoading && !messagesUnavailable && !messagesError && messages.length === 0 ? (
            <p className="field-note">This conversation has no messages yet.</p>
          ) : null}

          {messages.length > 0 ? (
            <ul className="engagement-message-list">
              {messages.map((message, index) => (
                <li
                  key={message.id ?? `${index}-${message.createdAt ?? ""}`}
                  className={
                    (message.authorKind ?? "").trim().toLowerCase() === "publisher"
                      ? "engagement-message engagement-message--own"
                      : "engagement-message"
                  }
                >
                  <p className="engagement-message-meta">
                    <strong>{authorLabel(message.authorKind)}</strong>
                    {message.authorKind ? <> · <code>{message.authorKind}</code></> : null}
                    {" · "}
                    {formatDateTime(message.createdAt)}
                  </p>
                  <p>{message.body ?? "—"}</p>
                </li>
              ))}
            </ul>
          ) : null}

          {replySuccess ? (
            <p className="notice notice-success" role="status">{replySuccess}</p>
          ) : null}

          {replyError && !replyFieldError ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">Reply was not sent</p>
              <p>{replyError}</p>
              {renderFieldIssues(replyErrorFields)}
              {replyErrorCode ? (
                <p className="field-note">Server code: <code>{replyErrorCode}</code>.</p>
              ) : null}
            </div>
          ) : null}

          <form className="form-stack" onSubmit={submitReply} noValidate>
            <TextArea
              id="support-reply-body"
              label="Reply"
              required
              rows={4}
              value={replyBody}
              hint="Your reply is sent as your organization and shown in this conversation."
              error={replyFieldError}
              onChange={(event) => setReplyBody(event.target.value)}
            />
            <div className="release-actions-row">
              <Button type="submit" size="large" loading={replyBusy} disabled={replyBusy}>
                Send reply
              </Button>
            </div>
          </form>
        </section>
      ) : null}
    </>
  );
}
