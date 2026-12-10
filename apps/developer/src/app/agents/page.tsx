"use client";

/**
 * /agents (D2): organization agents list.
 * Reads the org id stored by /join. No org id -> honest empty state linking
 * /join. Otherwise GET /dev/v1/organizations/{orgId}/agents; 404/501/network
 * failures show an unavailable banner (never a fake empty list).
 */

import { useEffect, useState } from "react";
import { Badge, Button, DataTable } from "@agentstore/ui";
import type { DataTableColumn, StatusTone } from "@agentstore/ui";
import {
  isUnavailableError,
  listOrgAgents,
  problemMessage,
  readStoredOrgId,
  type OrgAgentSummary,
} from "@/lib/devApi";
import { EmptyState } from "@/components/EmptyState";

function toneForState(state: string): StatusTone {
  switch (state) {
    case "live":
    case "published":
    case "approved":
      return "success";
    case "changes_requested":
    case "rolled_back":
      return "warning";
    case "rejected":
    case "suspended":
    case "revoked":
    case "removed":
      return "danger";
    case "submitted":
    case "validating":
    case "scanning":
    case "evaluating":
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

function formatUpdated(value?: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

const COLUMNS: DataTableColumn<OrgAgentSummary>[] = [
  {
    id: "name",
    header: "Name",
    render: (row) => (
      <>
        <span className="table-cell-label" aria-hidden="true">
          Name
        </span>
        <span>
          <a
            className="agent-list-link"
            href={`/agents/${encodeURIComponent(row.slug)}`}
          >
            {row.name}
          </a>
          {row.tagline ? (
            <span className="agent-tagline"> — {row.tagline}</span>
          ) : null}
        </span>
      </>
    ),
  },
  {
    id: "slug",
    header: "Slug",
    render: (row) => (
      <>
        <span className="table-cell-label" aria-hidden="true">
          Slug
        </span>
        <code>{row.slug}</code>
      </>
    ),
  },
  {
    id: "state",
    header: "State",
    render: (row) => (
      <>
        <span className="table-cell-label" aria-hidden="true">
          State
        </span>
        <Badge tone={toneForState(row.state)}>{stateLabel(row.state)}</Badge>
      </>
    ),
  },
  {
    id: "version",
    header: "Version",
    render: (row) => (
      <>
        <span className="table-cell-label" aria-hidden="true">
          Version
        </span>
        <span>{row.version || "—"}</span>
      </>
    ),
  },
  {
    id: "updatedAt",
    header: "Updated",
    render: (row) => (
      <>
        <span className="table-cell-label" aria-hidden="true">
          Updated
        </span>
        <span>{formatUpdated(row.updatedAt)}</span>
      </>
    ),
  },
];

export default function AgentsPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);
  const [items, setItems] = useState<OrgAgentSummary[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  async function load(id: string) {
    setLoading(true);
    setUnavailable(null);
    setLoadError(null);
    try {
      const result = await listOrgAgents(id);
      setItems(Array.isArray(result.items) ? result.items : []);
      setHasMore(Boolean(result.hasMore));
    } catch (error) {
      setItems([]);
      setHasMore(false);
      if (isUnavailableError(error)) {
        setUnavailable(
          `${problemMessage(error)} Your agents could not be loaded.`,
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
      void load(stored);
    }
    // load is stable enough for the mount read; org id never changes here.
  }, []);

  if (!orgChecked) {
    return (
      <>
        <h1>Agents</h1>
        <p role="status">Loading agents…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Agents"
        description="Select or create an organization first. No organization is stored in this browser yet, so there are no agents to show."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Agents</h1>
          <p>Agents owned by your organization. Selecting one opens its
          draft editor.</p>
        </div>
        <a className="button button-primary" href="/agents/new">
          New agent
        </a>
      </div>

      {unavailable ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">
            Agent service not connected yet
          </p>
          <p>{unavailable}</p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => void load(orgId)}
          >
            Try again
          </Button>
        </div>
      ) : null}

      {loadError ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Agents could not be loaded</p>
          <p>{loadError}</p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => void load(orgId)}
          >
            Try again
          </Button>
        </div>
      ) : null}

      {loading ? <p role="status">Loading agents…</p> : null}

      {!loading && !unavailable && !loadError && items.length === 0 ? (
        <section className="empty-state" aria-labelledby="agents-empty-title">
          <h2 id="agents-empty-title">No agents yet</h2>
          <p className="empty-state-text">
            Create your first agent to start its listing draft.
          </p>
          <p>
            <a className="button button-primary" href="/agents/new">
              New agent
            </a>
          </p>
        </section>
      ) : null}

      {!loading && items.length > 0 ? (
        <>
          <DataTable<OrgAgentSummary>
            columns={COLUMNS}
            rows={items}
            getRowId={(row) => row.slug}
            caption="Organization agents"
            ariaLabel="Organization agents"
            className="stack-table"
          />
          {hasMore ? (
            <p className="field-note">
              More agents exist than are shown on this page.
            </p>
          ) : null}
        </>
      ) : null}
    </>
  );
}
