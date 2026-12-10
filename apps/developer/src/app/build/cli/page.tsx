"use client";

/**
 * /build/cli (CLI and tokens): organization API tokens.
 *
 * Contract: GET/POST/DELETE /dev/v1/organizations/:orgId/tokens.
 * Minting and revoking are owner-only on the service (non-owners get a
 * refusal shown verbatim); listing is member-readable. The plaintext
 * token is returned once at creation and never listed again — it is
 * shown in a one-time banner with copy support, mirroring webhooks.
 * There is no lib helper for tokens yet, so calls use devApiRequest
 * directly; shapes are the fixed backend contract in routes/devTokens.ts.
 */

import { useEffect, useRef, useState } from "react";
import { Badge, Button, TextField } from "@agentstore/ui";
import {
  DevApiError,
  devApiRequest,
  isUnavailableError,
  newIdempotencyKey,
  problemMessage,
  readStoredOrgId,
  type ProblemField,
} from "@/lib/devApi";
import { EmptyState } from "@/components/EmptyState";

/* Scope codes are the exact strings the service accepts (TOKEN_SCOPES in
 * apps/api/src/orgs/tokens.ts). Help text is plain-language guidance; the
 * code itself is what is shown to the service and to token callers. */
const TOKEN_SCOPES = [
  { code: "agents:read", help: "Read your organization's agents." },
  { code: "agents:write", help: "Create and change your organization's agents." },
  { code: "releases:submit", help: "Submit releases for review." },
  { code: "analytics:read", help: "Read analytics for your agents." },
  { code: "finance:read", help: "Read earnings, statements, and payouts." },
  { code: "support:write", help: "Reply to support conversations." },
  { code: "webhooks:manage", help: "Create, test, and delete webhook endpoints." },
  { code: "audit:read", help: "Read the organization's audit history." },
  { code: "runs:execute", help: "Start agent runs." },
] as const;

interface ApiTokenItem {
  id: string;
  name: string;
  scopes: string[];
  createdBy?: string;
  expiresAt?: string;
  revokedAt?: string | null;
  lastUsedAt?: string | null;
  createdAt?: string;
}

interface CreatedToken {
  id: string;
  token: string;
}

function formatDateTime(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function isExpired(token: ApiTokenItem): boolean {
  if (token.revokedAt) return false;
  if (!token.expiresAt) return false;
  const expiry = new Date(token.expiresAt);
  return !Number.isNaN(expiry.getTime()) && expiry.getTime() <= Date.now();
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

function seg(value: string): string {
  return encodeURIComponent(value);
}

export default function CliPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  const [tokens, setTokens] = useState<ApiTokenItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadErrorCode, setLoadErrorCode] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createErrorCode, setCreateErrorCode] = useState<string | null>(null);
  const [createErrorFields, setCreateErrorFields] = useState<ProblemField[]>([]);
  const createIdempotencyKey = useRef(newIdempotencyKey());

  const [createdToken, setCreatedToken] = useState<CreatedToken | null>(null);
  const [tokenCopied, setTokenCopied] = useState<string | null>(null);

  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokeBusyId, setRevokeBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  async function loadTokens(id: string) {
    setLoading(true);
    setUnavailable(null);
    setLoadError(null);
    setLoadErrorCode(null);
    try {
      const page = await devApiRequest<{ items?: ApiTokenItem[] }>(
        `/dev/v1/organizations/${seg(id)}/tokens`,
      );
      setTokens(Array.isArray(page.items) ? page.items : []);
    } catch (error) {
      setTokens([]);
      if (error instanceof DevApiError) setLoadErrorCode(error.code);
      if (isUnavailableError(error)) {
        setUnavailable(
          `${problemMessage(error)} API tokens could not be loaded — this is not an empty list.`,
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
      void loadTokens(stored);
    }
    // Mount-only org read, mirroring /build/webhooks.
  }, []);

  function toggleScope(code: string, checked: boolean) {
    setSelectedScopes((previous) =>
      checked
        ? [...previous, code]
        : previous.filter((scope) => scope !== code),
    );
  }

  async function submitCreate(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId) return;
    setCreateError(null);
    setCreateErrorCode(null);
    setCreateErrorFields([]);
    setCreatedToken(null);
    setTokenCopied(null);
    setActionError(null);
    setActionSuccess(null);

    const trimmedName = name.trim();
    if (!trimmedName) {
      setCreateError("Give the token a name first, so you can tell it apart later.");
      return;
    }
    if (selectedScopes.length === 0) {
      setCreateError("Pick at least one scope for this token.");
      return;
    }

    setCreateBusy(true);
    try {
      const created = await devApiRequest<CreatedToken & { name?: string }>(
        `/dev/v1/organizations/${seg(orgId)}/tokens`,
        {
          method: "POST",
          body: { name: trimmedName, scopes: selectedScopes },
          idempotencyKey: createIdempotencyKey.current,
        },
      );
      createIdempotencyKey.current = newIdempotencyKey();
      setName("");
      setSelectedScopes([]);
      setCreatedToken(
        typeof created.token === "string" && created.token.length > 0
          ? { id: created.id ?? "", token: created.token }
          : null,
      );
      void loadTokens(orgId);
    } catch (error) {
      if (error instanceof DevApiError) {
        setCreateErrorCode(error.code);
        setCreateErrorFields(error.fields);
      }
      setCreateError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No token was created.`
          : problemMessage(error),
      );
    } finally {
      setCreateBusy(false);
    }
  }

  async function copyToken() {
    if (!createdToken) return;
    try {
      await navigator.clipboard.writeText(createdToken.token);
      setTokenCopied("Token copied.");
    } catch {
      setTokenCopied("Copy did not work in this browser — select the token text and copy it manually.");
    }
  }

  async function handleRevoke(token: ApiTokenItem) {
    if (!orgId) return;
    setActionError(null);
    setActionSuccess(null);
    setRevokeBusyId(token.id);
    try {
      await devApiRequest<unknown>(
        `/dev/v1/organizations/${seg(orgId)}/tokens/${seg(token.id)}`,
        { method: "DELETE" },
      );
      setConfirmRevokeId(null);
      setActionSuccess(`Token “${token.name}” revoked. It can no longer be used.`);
      void loadTokens(orgId);
    } catch (error) {
      setActionError(
        `${problemMessage(error)} The token “${token.name}” was not revoked.`,
      );
    } finally {
      setRevokeBusyId(null);
    }
  }

  if (!orgChecked) {
    return (
      <>
        <h1>CLI and tokens</h1>
        <p role="status">Loading API tokens…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="CLI and tokens"
        description="Select or create an organization first. No organization is stored in this browser yet, so API tokens cannot be loaded. Tokens let the command-line tool act for your organization; each one is scoped, shown once when created, and revocable here."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>CLI and tokens</h1>
          <p>
            API tokens that let the command-line tool act for your
            organization. Each token carries only the scopes you pick, is
            shown once when created, and can be revoked here at any time.
            Only the organization owner can create or revoke tokens.
          </p>
        </div>
      </div>

      {createdToken ? (
        <div className="banner engagement-secret-banner" role="alert">
          <p className="banner-title">Copy your token now — it is shown only once</p>
          <p>
            Save this token in your secret store now. It will not be shown
            again, and it is not listed with your tokens.
          </p>
          <code className="record-block">{createdToken.token}</code>
          <div className="release-actions-row">
            <Button type="button" variant="secondary" size="large" onClick={() => void copyToken()}>
              Copy token
            </Button>
            <Button
              type="button"
              size="large"
              onClick={() => {
                setCreatedToken(null);
                setTokenCopied(null);
              }}
            >
              I have saved the token
            </Button>
          </div>
          {tokenCopied ? <p role="status">{tokenCopied}</p> : null}
        </div>
      ) : null}

      <section className="panel" aria-labelledby="cli-create-title">
        <h2 id="cli-create-title">Create token</h2>
        <p>
          Name the token so you recognize it later, then pick the scopes it
          needs — nothing more. The service sets an expiry for new tokens;
          the exact date is shown in the list after creation.
        </p>

        {createError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Token was not created</p>
            <p>{createError}</p>
            {renderFieldIssues(createErrorFields)}
            {createErrorCode ? (
              <p className="field-note">Server code: <code>{createErrorCode}</code>.</p>
            ) : null}
          </div>
        ) : null}

        <form className="form-stack" onSubmit={submitCreate} noValidate>
          <TextField
            id="cli-token-name"
            label="Token name"
            required
            value={name}
            hint="For example “Local CLI — Maya's laptop”."
            onChange={(event) => setName(event.target.value)}
          />
          <fieldset className="eval-cases-fieldset">
            <legend>Scopes</legend>
            <ul className="token-scope-list">
              {TOKEN_SCOPES.map((scope) => (
                <li key={scope.code}>
                  <label className="token-scope-option">
                    <input
                      type="checkbox"
                      checked={selectedScopes.includes(scope.code)}
                      onChange={(event) => toggleScope(scope.code, event.target.checked)}
                    />
                    <span>
                      <span className="token-scope-code">{scope.code}</span>
                      <span className="token-scope-help">{scope.help}</span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
          <div className="release-actions-row">
            <Button type="submit" size="large" loading={createBusy} disabled={createBusy}>
              Create token
            </Button>
          </div>
        </form>
      </section>

      <section className="panel" aria-labelledby="cli-list-title">
        <h2 id="cli-list-title">Your tokens</h2>
        <p>Token values are never listed here — only their names, scopes, and dates.</p>

        {unavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Token service not connected yet</p>
            <p>{unavailable}</p>
            <Button type="button" variant="secondary" size="large" onClick={() => void loadTokens(orgId)}>
              Try again
            </Button>
          </div>
        ) : null}

        {loadError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Tokens could not be loaded</p>
            <p>{loadError}</p>
            {loadErrorCode ? (
              <p className="field-note">Server code: <code>{loadErrorCode}</code>.</p>
            ) : null}
            <Button type="button" variant="secondary" size="large" onClick={() => void loadTokens(orgId)}>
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

        {actionSuccess ? (
          <p className="notice notice-success" role="status">{actionSuccess}</p>
        ) : null}

        {loading ? <p role="status">Loading API tokens…</p> : null}

        {!loading && !unavailable && !loadError && tokens.length === 0 ? (
          <p className="field-note">
            No API tokens yet. Create one above when a tool needs to act for
            your organization without your browser session.
          </p>
        ) : null}

        {tokens.length > 0 ? (
          <ul className="catalog-list">
            {tokens.map((token) => {
              const confirming = confirmRevokeId === token.id;
              const revoked = Boolean(token.revokedAt);
              const expired = isExpired(token);
              return (
                <li key={token.id} className="catalog-row">
                  <div className="catalog-main">
                    <span className="catalog-title">{token.name}</span>{" "}
                    <span className="catalog-badges">
                      {revoked ? (
                        <Badge tone="neutral">Revoked</Badge>
                      ) : expired ? (
                        <Badge tone="warning">Expired</Badge>
                      ) : (
                        <Badge tone="success">Active</Badge>
                      )}
                    </span>
                    <div className="catalog-meta">
                      Created {formatDateTime(token.createdAt)}
                      {token.expiresAt ? ` · Expires ${formatDateTime(token.expiresAt)}` : ""}
                      {token.revokedAt ? ` · Revoked ${formatDateTime(token.revokedAt)}` : ""}
                      {token.lastUsedAt ? ` · Last used ${formatDateTime(token.lastUsedAt)}` : " · Last used —"}
                    </div>
                    {token.scopes.length > 0 ? (
                      <ul className="chip-list" aria-label={`Scopes for ${token.name}`}>
                        {token.scopes.map((scope) => (
                          <li key={scope}>
                            <span className="studio-scope-chip">{scope}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className="catalog-meta">No scopes listed.</div>
                    )}
                    {token.createdBy ? (
                      <div className="catalog-meta">
                        Created by <code>{token.createdBy}</code>
                      </div>
                    ) : null}
                    {confirming ? (
                      <div className="release-inline-confirm">
                        <p>
                          Revoke the token “{token.name}”? Tools using it will
                          stop working immediately. This cannot be undone —
                          create a new token instead.
                        </p>
                        <div className="release-actions-row">
                          <Button
                            type="button"
                            variant="danger"
                            size="large"
                            loading={revokeBusyId === token.id}
                            disabled={revokeBusyId === token.id}
                            onClick={() => void handleRevoke(token)}
                          >
                            Revoke token
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            size="large"
                            disabled={revokeBusyId === token.id}
                            onClick={() => setConfirmRevokeId(null)}
                          >
                            Cancel
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                  {!confirming && !revoked ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="large"
                      aria-label={`Revoke token ${token.name}`}
                      onClick={() => {
                        setActionError(null);
                        setActionSuccess(null);
                        setConfirmRevokeId(token.id);
                      }}
                    >
                      Revoke token
                    </Button>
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
