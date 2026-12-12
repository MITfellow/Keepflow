"use client";

/**
 * /releases/preview-channels (D12): preview channels and invites.
 *
 * Contract (fixed backend, parallel build): session-cookie /dev/v1 calls
 * via @/lib/previewApi (transport in @/lib/devApi). A channel pins one
 * agent version; invites carry a token returned once at creation. The
 * share path shown here (/preview/redeem/<token>) is the redeem path the
 * storefront/link uses — this portal has no redeem page. Redeeming an
 * invite (POST /v1/preview/:token/redeem) and running a preview
 * (POST /v1/preview/runs) are consumer/storefront actions and are not
 * built in this UI; only an explanatory note mentions them.
 *
 * Version default: the selected agent summary's version (listOrgAgents).
 * getOrgAgent versions, when returned, populate a version Select; when no
 * versions come back the version stays an editable text field.
 */

import { useCallback, useEffect, useState } from "react";
import { Badge, Button, DataTable, Select, TextField } from "@agentstore/ui";
import type { DataTableColumn, StatusTone } from "@agentstore/ui";
import {
  DevApiError,
  fieldMessage,
  getOrgAgent,
  isUnavailableError,
  listOrgAgents,
  problemMessage,
  readStoredOrgId,
  type OrgAgentSummary,
  type OrgAgentVersionSummary,
  type ProblemField,
} from "@/lib/devApi";
import {
  closePreviewChannel,
  createPreviewChannel,
  createPreviewChannelInvite,
  listPreviewChannelInvites,
  listPreviewChannels,
  previewRedeemPath,
  type PreviewChannel,
  type PreviewChannelInvite,
} from "@/lib/previewApi";
import { EmptyState } from "@/components/EmptyState";

function toneForChannelStatus(status: string): StatusTone {
  switch (status.toLowerCase()) {
    case "open":
    case "active":
      return "success";
    case "closed":
      return "neutral";
    default:
      return "neutral";
  }
}

function stateLabel(state: string): string {
  const spaced = state.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function formatDateTime(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function channelLabel(channel: PreviewChannel): string {
  const name = channel.name?.trim();
  return name ? name : "Unnamed channel";
}

interface LatestInvite {
  channelId: string;
  token: string;
  invite: PreviewChannelInvite;
}

export default function PreviewChannelsPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  /* Agents + versions (create-channel form) */
  const [agents, setAgents] = useState<OrgAgentSummary[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsUnavailable, setAgentsUnavailable] = useState<string | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [selectedSlug, setSelectedSlug] = useState("");
  const [versions, setVersions] = useState<OrgAgentVersionSummary[]>([]);
  const [version, setVersion] = useState("");
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsUnavailable, setVersionsUnavailable] = useState<string | null>(null);
  const [versionsError, setVersionsError] = useState<string | null>(null);

  /* Create channel */
  const [channelName, setChannelName] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [createSuccess, setCreateSuccess] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createErrorCode, setCreateErrorCode] = useState<string | null>(null);
  const [createFields, setCreateFields] = useState<ProblemField[]>([]);

  /* Channels list */
  const [channels, setChannels] = useState<PreviewChannel[]>([]);
  const [channelsLoading, setChannelsLoading] = useState(false);
  const [channelsUnavailable, setChannelsUnavailable] = useState<string | null>(null);
  const [channelsError, setChannelsError] = useState<string | null>(null);
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);

  /* Selected channel: invites, token, close */
  const [invites, setInvites] = useState<PreviewChannelInvite[]>([]);
  const [invitesLoading, setInvitesLoading] = useState(false);
  const [invitesUnavailable, setInvitesUnavailable] = useState<string | null>(null);
  const [invitesError, setInvitesError] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteTtlDays, setInviteTtlDays] = useState("");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [inviteErrorCode, setInviteErrorCode] = useState<string | null>(null);
  const [inviteFields, setInviteFields] = useState<ProblemField[]>([]);
  const [latestInvite, setLatestInvite] = useState<LatestInvite | null>(null);
  const [copyStatus, setCopyStatus] = useState("");
  const [closeConfirm, setCloseConfirm] = useState(false);
  const [closeBusy, setCloseBusy] = useState(false);
  const [closeSuccess, setCloseSuccess] = useState<string | null>(null);
  const [closeError, setCloseError] = useState<string | null>(null);

  const loadChannels = useCallback(async (id: string) => {
    setChannelsLoading(true);
    setChannelsUnavailable(null);
    setChannelsError(null);
    try {
      const result = await listPreviewChannels(id);
      setChannels(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setChannels([]);
      if (isUnavailableError(error)) {
        setChannelsUnavailable(
          `${problemMessage(error)} Your preview channels could not be loaded.`,
        );
      } else {
        setChannelsError(problemMessage(error));
      }
    } finally {
      setChannelsLoading(false);
    }
  }, []);

  const loadInvites = useCallback(async (id: string, channelId: string) => {
    setInvitesLoading(true);
    setInvitesUnavailable(null);
    setInvitesError(null);
    try {
      const result = await listPreviewChannelInvites(id, channelId);
      setInvites(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setInvites([]);
      if (isUnavailableError(error)) {
        setInvitesUnavailable(
          `${problemMessage(error)} Invites for this channel could not be loaded.`,
        );
      } else {
        setInvitesError(problemMessage(error));
      }
    } finally {
      setInvitesLoading(false);
    }
  }, []);

  const loadVersions = useCallback(
    async (id: string, slug: string, summaryVersion: string) => {
      setVersionsLoading(true);
      setVersionsUnavailable(null);
      setVersionsError(null);
      try {
        const detail = await getOrgAgent(id, slug);
        const list = (Array.isArray(detail.versions) ? detail.versions : []).filter(
          (entry) => entry.version,
        );
        setVersions(list);
        if (
          list.length > 0 &&
          !list.some((entry) => entry.version === summaryVersion)
        ) {
          setVersion(list[0]?.version ?? "");
        }
      } catch (error) {
        setVersions([]);
        if (isUnavailableError(error)) {
          setVersionsUnavailable(
            `${problemMessage(error)} Versions for “${slug}” could not be loaded. You can still type a version below.`,
          );
        } else {
          setVersionsError(problemMessage(error));
        }
      } finally {
        setVersionsLoading(false);
      }
    },
    [],
  );

  const loadAgents = useCallback(
    async (id: string): Promise<OrgAgentSummary[]> => {
      setAgentsLoading(true);
      setAgentsUnavailable(null);
      setAgentsError(null);
      try {
        const result = await listOrgAgents(id);
        const items = Array.isArray(result.items) ? result.items : [];
        setAgents(items);
        return items;
      } catch (error) {
        setAgents([]);
        if (isUnavailableError(error)) {
          setAgentsUnavailable(
            `${problemMessage(error)} Your agents could not be loaded.`,
          );
        } else {
          setAgentsError(problemMessage(error));
        }
        return [];
      } finally {
        setAgentsLoading(false);
      }
    },
    [],
  );

  const initPage = useCallback(
    async (id: string) => {
      const items = await loadAgents(id);
      void loadChannels(id);
      const first = items[0];
      if (first) {
        setSelectedSlug(first.slug);
        setVersion(first.version ?? "");
        void loadVersions(id, first.slug, first.version ?? "");
      }
    },
    [loadAgents, loadChannels, loadVersions],
  );

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void initPage(stored);
    }
    // Mount-only org read, mirroring /agents and /releases.
  }, [initPage]);

  function onSelectAgent(slug: string) {
    setSelectedSlug(slug);
    setVersions([]);
    setVersionsUnavailable(null);
    setVersionsError(null);
    const summary = agents.find((agent) => agent.slug === slug);
    setVersion(summary?.version ?? "");
    if (orgId && slug) {
      void loadVersions(orgId, slug, summary?.version ?? "");
    }
  }

  const selectedSummary = agents.find((agent) => agent.slug === selectedSlug);
  const selectedChannel =
    channels.find((channel) => channel.id === selectedChannelId) ?? null;
  const channelIsClosed =
    selectedChannel?.status.toLowerCase() === "closed";
  const sharePath = latestInvite ? previewRedeemPath(latestInvite.token) : "";

  /* Client-side empty/invalid messages render inline on their field
     (input preserved); server refusals still use the form banners. */
  const createAgentFieldError = createError?.startsWith("Select an agent")
    ? createError
    : undefined;
  const createVersionFieldError = createError?.startsWith(
    "Choose or type the version",
  )
    ? createError
    : undefined;
  const inviteEmailFieldError = inviteError?.startsWith(
    "Enter the invitee email",
  )
    ? inviteError
    : undefined;
  const inviteTtlFieldError = inviteError?.startsWith("Expires after must")
    ? inviteError
    : undefined;

  function selectChannel(channel: PreviewChannel) {
    setSelectedChannelId(channel.id);
    setCloseConfirm(false);
    setCloseSuccess(null);
    setCloseError(null);
    setLatestInvite(null);
    setCopyStatus("");
    setInviteError(null);
    setInviteErrorCode(null);
    setInviteFields([]);
    if (orgId) {
      void loadInvites(orgId, channel.id);
    }
  }

  /* ---- Create channel ---- */

  async function createChannel(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId) return;
    setCreateSuccess(null);
    setCreateError(null);
    setCreateErrorCode(null);
    setCreateFields([]);
    if (!selectedSlug) {
      setCreateError("Select an agent first.");
      return;
    }
    const pinnedVersion = version.trim();
    if (!pinnedVersion) {
      setCreateError("Choose or type the version to pin for this channel.");
      return;
    }
    setCreateBusy(true);
    try {
      const created = await createPreviewChannel(orgId, {
        agentSlug: selectedSlug,
        version: pinnedVersion,
        name: channelName.trim() || undefined,
      });
      setChannelName("");
      setCreateSuccess(
        `Created preview channel “${channelLabel(created)}” for ${created.agentSlug}@${created.version}.`,
      );
      await loadChannels(orgId);
      if (created.id) {
        setSelectedChannelId(created.id);
        setCloseConfirm(false);
        setCloseSuccess(null);
        setCloseError(null);
        setLatestInvite(null);
        setCopyStatus("");
        void loadInvites(orgId, created.id);
      }
    } catch (error) {
      if (error instanceof DevApiError && error.fields.length > 0) {
        setCreateFields(error.fields);
      }
      setCreateErrorCode(error instanceof DevApiError ? error.code : null);
      setCreateError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No channel was created.`
          : problemMessage(error),
      );
    } finally {
      setCreateBusy(false);
    }
  }

  /* ---- Invites ---- */

  async function createInvite(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId || !selectedChannel) return;
    setInviteError(null);
    setInviteErrorCode(null);
    setInviteFields([]);
    const email = inviteEmail.trim();
    if (!email) {
      setInviteError("Enter the invitee email address.");
      return;
    }
    let ttlDays: number | undefined;
    const ttlText = inviteTtlDays.trim();
    if (ttlText !== "") {
      const parsed = Number(ttlText);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        setInviteError(
          "Expires after must be a whole number of days greater than zero, for example 7. Leave it empty for the service default.",
        );
        return;
      }
      ttlDays = parsed;
    }
    setInviteBusy(true);
    try {
      const result = await createPreviewChannelInvite(orgId, selectedChannel.id, {
        email,
        ttlDays,
      });
      setLatestInvite({
        channelId: selectedChannel.id,
        token: result.token,
        invite: result.invite,
      });
      setCopyStatus("");
      setInviteEmail("");
      setInviteTtlDays("");
      await loadInvites(orgId, selectedChannel.id);
    } catch (error) {
      if (error instanceof DevApiError && error.fields.length > 0) {
        setInviteFields(error.fields);
      }
      setInviteErrorCode(error instanceof DevApiError ? error.code : null);
      setInviteError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No invite was created, so no token was issued.`
          : problemMessage(error),
      );
    } finally {
      setInviteBusy(false);
    }
  }

  async function copyText(text: string, label: string) {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard is not available in this browser context.");
      }
      await navigator.clipboard.writeText(text);
      setCopyStatus(`${label} copied.`);
    } catch {
      setCopyStatus(
        "Copy failed — select the text and copy it manually.",
      );
    }
  }

  /* ---- Close channel ---- */

  async function closeChannel() {
    if (!orgId || !selectedChannel) return;
    setCloseBusy(true);
    setCloseError(null);
    setCloseSuccess(null);
    try {
      await closePreviewChannel(orgId, selectedChannel.id);
      setCloseConfirm(false);
      setLatestInvite(null);
      setCopyStatus("");
      setCloseSuccess(
        `Closed preview channel “${channelLabel(selectedChannel)}”. Its invites are listed below.`,
      );
      await loadChannels(orgId);
    } catch (error) {
      setCloseError(
        isUnavailableError(error)
          ? `${problemMessage(error)} The channel was not closed.`
          : problemMessage(error),
      );
    } finally {
      setCloseBusy(false);
    }
  }

  const channelColumns: DataTableColumn<PreviewChannel>[] = [
    {
      id: "name",
      header: "Name",
      render: (row) => {
        const selected = row.id === selectedChannelId;
        return (
          <>
            <span className="table-cell-label" aria-hidden="true">
              Name
            </span>
            <button
              type="button"
              className="release-row-button"
              aria-current={selected ? true : undefined}
              onClick={() => selectChannel(row)}
            >
              {channelLabel(row)}
              {selected ? <span className="visually-hidden"> (selected)</span> : null}
            </button>
          </>
        );
      },
    },
    {
      id: "agentVersion",
      header: "Agent and version",
      render: (row) => (
        <>
          <span className="table-cell-label" aria-hidden="true">
            Agent and version
          </span>
          <code>
            {row.agentSlug}@{row.version}
          </code>
        </>
      ),
    },
    {
      id: "status",
      header: "Status",
      render: (row) => (
        <>
          <span className="table-cell-label" aria-hidden="true">
            Status
          </span>
          <Badge tone={toneForChannelStatus(row.status)}>
            {stateLabel(row.status)}
          </Badge>
        </>
      ),
    },
    {
      id: "createdAt",
      header: "Created",
      render: (row) => (
        <>
          <span className="table-cell-label" aria-hidden="true">
            Created
          </span>
          <span>{formatDateTime(row.createdAt)}</span>
        </>
      ),
    },
  ];

  const inviteColumns: DataTableColumn<PreviewChannelInvite>[] = [
    {
      id: "email",
      header: "Email",
      render: (row) => (
        <>
          <span className="table-cell-label" aria-hidden="true">
            Email
          </span>
          <span className="preview-email">{row.email}</span>
        </>
      ),
    },
    {
      id: "expiresAt",
      header: "Expires",
      render: (row) => (
        <>
          <span className="table-cell-label" aria-hidden="true">
            Expires
          </span>
          <span>{formatDateTime(row.expiresAt)}</span>
        </>
      ),
    },
    {
      id: "redeemedAt",
      header: "Redeemed",
      render: (row) => (
        <>
          <span className="table-cell-label" aria-hidden="true">
            Redeemed
          </span>
          {row.redeemedAt ? (
            <span title={row.redeemedAt}>
              <span aria-hidden>✓</span>
              <span className="visually-hidden">Redeemed</span>
            </span>
          ) : (
            <span>
              <span aria-hidden>—</span>
              <span className="visually-hidden">Not redeemed</span>
            </span>
          )}
        </>
      ),
    },
  ];

  if (!orgChecked) {
    return (
      <>
        <h1>Preview channels</h1>
        <p role="status">Loading preview channels…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Preview channels"
        description="Select or create an organization first. No organization is stored in this browser yet, so preview channels and invites cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Preview channels</h1>
          <p>
            Let named testers try a pinned version before it is published.
            Create a channel for one agent version, then invite people by
            email and share each invite link yourself.
          </p>
        </div>
      </div>

      <div className="notice" role="note">
        <p>
          Redeeming an invite and running a preview happen outside this
          portal, in the storefront a tester signs in to (
          <code>POST /v1/preview/:token/redeem</code> and{" "}
          <code>POST /v1/preview/runs</code>). This page only creates
          channels and invites; it does not redeem tokens or run previews.
        </p>
      </div>

      {/* Create a preview channel */}
      <section className="panel" aria-labelledby="preview-create-title">
        <h2 id="preview-create-title">Create a preview channel</h2>
        <p>
          A channel pins one exact version of one agent. Testers invited to
          the channel preview that pinned version.
        </p>

        {agentsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Agent service not connected yet</p>
            <p>{agentsUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void initPage(orgId)}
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
              onClick={() => void initPage(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {agentsLoading ? <p role="status">Loading agents…</p> : null}

        {!agentsLoading &&
        !agentsUnavailable &&
        !agentsError &&
        agents.length === 0 ? (
          <>
            <p className="field-note">
              No agents yet. Create an agent first, then come back to make a
              preview channel for it.
            </p>
            <p>
              <a className="button button-primary" href="/agents/new">
                New agent
              </a>
            </p>
          </>
        ) : null}

        {agents.length > 0 ? (
          <form className="form-stack" onSubmit={createChannel} noValidate>
            <Select
              id="preview-channel-agent"
              label="Agent"
              required
              value={selectedSlug}
              disabled={agentsLoading}
              error={
                fieldMessage(createFields, ["agentSlug"]) ??
                createAgentFieldError
              }
              onChange={(event) => onSelectAgent(event.target.value)}
            >
              <option value="">Select an agent</option>
              {agents.map((agent) => (
                <option key={agent.slug} value={agent.slug}>
                  {agent.name} ({agent.slug})
                </option>
              ))}
            </Select>

            {versionsUnavailable ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">
                  Version service not connected yet
                </p>
                <p>{versionsUnavailable}</p>
                <Button
                  type="button"
                  variant="secondary"
                  size="large"
                  onClick={() =>
                    void loadVersions(
                      orgId,
                      selectedSlug,
                      selectedSummary?.version ?? "",
                    )
                  }
                >
                  Try again
                </Button>
              </div>
            ) : null}

            {versionsError ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">Versions could not be loaded</p>
                <p>{versionsError}</p>
                <Button
                  type="button"
                  variant="secondary"
                  size="large"
                  onClick={() =>
                    void loadVersions(
                      orgId,
                      selectedSlug,
                      selectedSummary?.version ?? "",
                    )
                  }
                >
                  Try again
                </Button>
              </div>
            ) : null}

            {versionsLoading ? <p role="status">Loading versions…</p> : null}

            {versions.length > 0 ? (
              <Select
                id="preview-channel-version"
                label="Version"
                required
                value={version}
                disabled={versionsLoading}
                hint="Defaults to the agent's current version from the agents list."
                error={
                  fieldMessage(createFields, ["version"]) ??
                  createVersionFieldError
                }
                onChange={(event) => setVersion(event.target.value)}
              >
                {versions.map((entry) => (
                  <option key={entry.version} value={entry.version}>
                    {entry.version}
                    {entry.state ? ` (${stateLabel(entry.state)})` : ""}
                  </option>
                ))}
              </Select>
            ) : (
              <TextField
                id="preview-channel-version"
                label="Version"
                required
                value={version}
                disabled={versionsLoading}
                hint={
                  versionsLoading
                    ? undefined
                    : "Exact version to pin, for example 1.2.0. No versions were returned for this agent, so type the version to pin."
                }
                error={
                  fieldMessage(createFields, ["version"]) ??
                  createVersionFieldError
                }
                onChange={(event) => setVersion(event.target.value)}
              />
            )}

            <TextField
              id="preview-channel-name"
              label="Channel name (optional)"
              value={channelName}
              hint="A label testers recognise, for example Beta testers."
              error={fieldMessage(createFields, ["name"])}
              onChange={(event) => setChannelName(event.target.value)}
            />

            {createSuccess ? (
              <p className="notice notice-success" role="status">
                {createSuccess}
              </p>
            ) : null}

            {createError &&
            !createAgentFieldError &&
            !createVersionFieldError ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">
                  Preview channel was not created
                </p>
                <p>{createError}</p>
                {createErrorCode ? (
                  <p className="field-note">
                    Server code: <code>{createErrorCode}</code>.
                  </p>
                ) : null}
                {createFields.length > 0 ? (
                  <ul className="field-issues">
                    {createFields.map((field, index) => (
                      <li key={`${field.path}-${index}`}>
                        <code>{field.path || "channel"}</code>:{" "}
                        {field.message ?? field.issue ?? "Check this field."}
                        {field.message && field.issue
                          ? ` (${field.issue})`
                          : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}

            <div className="release-actions-row">
              <Button
                type="submit"
                size="large"
                loading={createBusy}
                disabled={!selectedSlug || createBusy}
              >
                Create preview channel
              </Button>
              {!selectedSlug ? (
                <span className="field-note">Select an agent first.</span>
              ) : null}
            </div>
          </form>
        ) : null}
      </section>

      {/* Channels list */}
      <section className="panel" aria-labelledby="preview-channels-title">
        <h2 id="preview-channels-title">Preview channels</h2>
        <p>Select a channel to see and manage its invites.</p>

        {channelsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">
              Preview channel service not connected yet
            </p>
            <p>{channelsUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadChannels(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {channelsError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Preview channels could not be loaded</p>
            <p>{channelsError}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadChannels(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {channelsLoading ? (
          <p role="status">Loading preview channels…</p>
        ) : null}

        {!channelsLoading && !channelsUnavailable && !channelsError ? (
          <DataTable<PreviewChannel>
            columns={channelColumns}
            rows={channels}
            getRowId={(row) => row.id}
            caption="Preview channels"
            ariaLabel="Preview channels"
            className="stack-table"
            empty={
              <p>
                No preview channels yet. Create one above to invite testers
                to a pinned version.
              </p>
            }
          />
        ) : null}

        <div className="release-actions-row">
          <Button
            type="button"
            variant="secondary"
            size="large"
            loading={channelsLoading}
            onClick={() => void loadChannels(orgId)}
          >
            Refresh channels
          </Button>
        </div>
      </section>

      {/* Selected channel detail */}
      <section className="panel" aria-labelledby="preview-detail-title">
        <h2 id="preview-detail-title">Channel details</h2>

        {!selectedChannel ? (
          <p className="field-note">
            Select a channel above to see its invites and create new ones.
          </p>
        ) : (
          <>
            <p className="studio-selected-agent">
              <strong>{channelLabel(selectedChannel)}</strong>
              <code>
                {selectedChannel.agentSlug}@{selectedChannel.version}
              </code>
              <Badge tone={toneForChannelStatus(selectedChannel.status)}>
                {stateLabel(selectedChannel.status)}
              </Badge>
            </p>
            <p className="preview-channel-meta">
              Created {formatDateTime(selectedChannel.createdAt)}
            </p>

            {closeSuccess ? (
              <p className="notice notice-success" role="status">
                {closeSuccess}
              </p>
            ) : null}

            {closeError ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">Channel was not closed</p>
                <p>{closeError}</p>
              </div>
            ) : null}

            {channelIsClosed ? (
              <p className="field-note">
                This channel is closed. Its invites are listed below; new
                invites cannot be created for it.
              </p>
            ) : closeConfirm ? (
              <div className="release-inline-confirm" role="alert">
                <p>
                  Close preview channel “{channelLabel(selectedChannel)}”
                  ({selectedChannel.agentSlug}@{selectedChannel.version})?
                  Closed channels cannot take new invites. This cannot be
                  undone from this page.
                </p>
                <div className="release-actions-row">
                  <Button
                    type="button"
                    variant="danger"
                    size="large"
                    loading={closeBusy}
                    onClick={() => void closeChannel()}
                  >
                    Confirm close
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="large"
                    disabled={closeBusy}
                    onClick={() => setCloseConfirm(false)}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            ) : (
              <div className="release-actions-row">
                <Button
                  type="button"
                  variant="danger"
                  size="large"
                  aria-label={`Close preview channel ${channelLabel(selectedChannel)}`}
                  onClick={() => setCloseConfirm(true)}
                >
                  Close channel
                </Button>
              </div>
            )}

            {latestInvite && latestInvite.channelId === selectedChannel.id ? (
              <div
                className="preview-token-panel"
                role="status"
                aria-labelledby="preview-token-title"
              >
                <h3 id="preview-token-title">
                  Invite token — shown only once
                </h3>
                <p>
                  <strong>
                    Share this link securely; it is shown only once.
                  </strong>{" "}
                  Copy it now and send it to the invitee yourself. This
                  token cannot be retrieved again from this page.
                </p>
                <p>Invitee opens this link while signed in to redeem.</p>
                {latestInvite.invite.email || latestInvite.invite.expiresAt ? (
                  <p className="preview-channel-meta">
                    {latestInvite.invite.email
                      ? `For ${latestInvite.invite.email}`
                      : null}
                    {latestInvite.invite.email &&
                    latestInvite.invite.expiresAt
                      ? " · "
                      : null}
                    {latestInvite.invite.expiresAt
                      ? `Expires ${formatDateTime(latestInvite.invite.expiresAt)}`
                      : null}
                  </p>
                ) : null}
                <p>
                  <span className="preview-token-label">Share path</span>
                  <code className="preview-token-value">{sharePath}</code>
                </p>
                <p>
                  <span className="preview-token-label">Token</span>
                  <code className="preview-token-value">
                    {latestInvite.token}
                  </code>
                </p>
                <div className="preview-token-actions">
                  <Button
                    type="button"
                    variant="secondary"
                    size="large"
                    onClick={() => void copyText(sharePath, "Share path")}
                  >
                    Copy share path
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="large"
                    onClick={() =>
                      void copyText(latestInvite.token, "Token")
                    }
                  >
                    Copy token
                  </Button>
                  <Button
                    type="button"
                    variant="plain"
                    size="large"
                    onClick={() => {
                      setLatestInvite(null);
                      setCopyStatus("");
                    }}
                  >
                    Hide token
                  </Button>
                </div>
                {copyStatus ? (
                  <p role="status" className="preview-channel-meta">
                    {copyStatus}
                  </p>
                ) : null}
              </div>
            ) : null}

            <h3>Invites</h3>

            {invitesUnavailable ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">
                  Invite service not connected yet
                </p>
                <p>{invitesUnavailable}</p>
                <Button
                  type="button"
                  variant="secondary"
                  size="large"
                  onClick={() => void loadInvites(orgId, selectedChannel.id)}
                >
                  Try again
                </Button>
              </div>
            ) : null}

            {invitesError ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">Invites could not be loaded</p>
                <p>{invitesError}</p>
                <Button
                  type="button"
                  variant="secondary"
                  size="large"
                  onClick={() => void loadInvites(orgId, selectedChannel.id)}
                >
                  Try again
                </Button>
              </div>
            ) : null}

            {invitesLoading ? <p role="status">Loading invites…</p> : null}

            {!invitesLoading && !invitesUnavailable && !invitesError ? (
              <DataTable<PreviewChannelInvite>
                columns={inviteColumns}
                rows={invites}
                getRowId={(row) => row.id}
                caption="Preview channel invites"
                ariaLabel="Preview channel invites"
                className="stack-table"
                empty={<p>No invites yet for this channel.</p>}
              />
            ) : null}

            <form className="form-stack" onSubmit={createInvite} noValidate>
              <h3>Create an invite</h3>
              <p className="field-note">
                The token is shown to you once after creating the invite;
                share the link yourself. No email is sent by this page.
              </p>
              <TextField
                id="preview-invite-email"
                label="Invitee email"
                required
                type="email"
                inputMode="email"
                autoComplete="off"
                disabled={channelIsClosed}
                value={inviteEmail}
                error={
                  fieldMessage(inviteFields, ["email"]) ?? inviteEmailFieldError
                }
                onChange={(event) => setInviteEmail(event.target.value)}
              />
              <TextField
                id="preview-invite-ttl"
                label="Expires after (days, optional)"
                type="number"
                inputMode="numeric"
                min={1}
                step={1}
                disabled={channelIsClosed}
                value={inviteTtlDays}
                hint="Leave empty for the service default."
                error={
                  fieldMessage(inviteFields, ["ttlDays"]) ?? inviteTtlFieldError
                }
                onChange={(event) => setInviteTtlDays(event.target.value)}
              />

              {inviteError && !inviteEmailFieldError && !inviteTtlFieldError ? (
                <div className="banner banner-danger" role="alert">
                  <p className="banner-title">Invite was not created</p>
                  <p>{inviteError}</p>
                  {inviteErrorCode ? (
                    <p className="field-note">
                      Server code: <code>{inviteErrorCode}</code>.
                    </p>
                  ) : null}
                  {inviteFields.length > 0 ? (
                    <ul className="field-issues">
                      {inviteFields.map((field, index) => (
                        <li key={`${field.path}-${index}`}>
                          <code>{field.path || "invite"}</code>:{" "}
                          {field.message ??
                            field.issue ??
                            "Check this field."}
                          {field.message && field.issue
                            ? ` (${field.issue})`
                            : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}

              <div className="release-actions-row">
                <Button
                  type="submit"
                  size="large"
                  loading={inviteBusy}
                  disabled={channelIsClosed || inviteBusy}
                >
                  Create invite
                </Button>
                {channelIsClosed ? (
                  <span className="field-note">
                    This channel is closed, so new invites cannot be created.
                  </span>
                ) : null}
              </div>
            </form>
          </>
        )}
      </section>
    </>
  );
}
