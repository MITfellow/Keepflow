import * as React from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { DataTable, type DataTableColumn, type DataTableDensity, type SortState } from "../DataTable";
import { Badge, LISTING_STATUS_META, type ListingStatus } from "../Badge";
import { Button } from "../Button";

const meta: Meta = { title: "UI/DataTable" };
export default meta;
type Story = StoryObj;

interface AgentRow {
  id: string;
  name: string;
  status: ListingStatus;
  version: string;
  installs: number;
  successRate: number;
  sample: number;
  updated: string;
}

const ROWS: AgentRow[] = [
  { id: "atlas", name: "Atlas", status: "live", version: "v1.4.1", installs: 12408, successRate: 97, sample: 842, updated: "Dec 9, 2026" },
  { id: "beacon", name: "Beacon", status: "rolling_out", version: "v2.0.0", installs: 3911, successRate: 94, sample: 311, updated: "Dec 8, 2026" },
  { id: "cinder", name: "Cinder", status: "in_review", version: "v0.9.3", installs: 0, successRate: 0, sample: 0, updated: "Dec 9, 2026" },
  { id: "delta", name: "Delta", status: "changes_requested", version: "v1.1.0", installs: 812, successRate: 88, sample: 64, updated: "Dec 7, 2026" },
  { id: "ember", name: "Ember", status: "suspended", version: "v3.2.1", installs: 22040, successRate: 91, sample: 1502, updated: "Dec 5, 2026" },
];

const COLUMNS: DataTableColumn<AgentRow>[] = [
  {
    id: "name",
    header: "Agent",
    sortable: true,
    sortValue: (row) => row.name,
    render: (row) => <strong>{row.name}</strong>,
  },
  {
    id: "status",
    header: "Status",
    sortable: true,
    sortValue: (row) => LISTING_STATUS_META[row.status].label,
    render: (row) => {
      const metaForStatus = LISTING_STATUS_META[row.status];
      return (
        <Badge tone={metaForStatus.tone} pulsing={metaForStatus.pulsing}>
          {metaForStatus.label}
        </Badge>
      );
    },
  },
  {
    id: "version",
    header: "Latest version",
    render: (row) => row.version,
  },
  {
    id: "installs",
    header: "Installs",
    numeric: true,
    sortable: true,
    sortValue: (row) => row.installs,
    render: (row) => row.installs.toLocaleString("en-US"),
  },
  {
    id: "successRate",
    header: "Success rate",
    numeric: true,
    sortable: true,
    sortValue: (row) => row.successRate,
    render: (row) =>
      row.sample > 0 ? `${row.successRate}% · n=${row.sample}` : "Not enough data yet",
  },
  {
    id: "updated",
    header: "Updated",
    sortable: true,
    sortValue: (row) => row.updated,
    render: (row) => row.updated,
  },
];

function sortedRows(sort: SortState | null): AgentRow[] {
  if (!sort) return ROWS;
  const column = COLUMNS.find((c) => c.id === sort.key);
  const getValue = column?.sortValue;
  if (!getValue) return ROWS;
  const factor = sort.direction === "asc" ? 1 : -1;
  return [...ROWS].sort((a, b) => {
    const av = getValue(a);
    const bv = getValue(b);
    if (typeof av === "number" && typeof bv === "number") return (av - bv) * factor;
    return String(av).localeCompare(String(bv)) * factor;
  });
}

function TableDemo({
  density = "comfortable",
  initialSort = { key: "name", direction: "asc" } as SortState | null,
}: {
  density?: DataTableDensity;
  initialSort?: SortState | null;
}) {
  const [sort, setSort] = React.useState<SortState | null>(initialSort);
  return (
    <div style={{ width: "min(960px, 92vw)" }}>
      <DataTable<AgentRow>
        columns={COLUMNS}
        rows={sortedRows(sort)}
        getRowId={(row) => row.id}
        caption="Agents"
        density={density}
        sort={sort}
        onSortChange={setSort}
      />
      <p style={{ fontSize: 13, color: "var(--text-2)", marginTop: 8 }}>
        Click a sortable header: asc → desc → default. Rows are pre-sorted by the caller
        (portal tables sort server-side; sort lives in the URL).
      </p>
    </div>
  );
}

export const DefaultComfortable: Story = {
  render: () => <TableDemo />,
};

export const CompactDensity: Story = {
  render: () => <TableDemo density="compact" />,
};

export const Loading: Story = {
  render: () => (
    <div style={{ width: "min(960px, 92vw)" }}>
      <DataTable<AgentRow>
        columns={COLUMNS}
        rows={[]}
        getRowId={(row) => row.id}
        caption="Agents"
        loading
      />
    </div>
  ),
};

export const Empty: Story = {
  render: () => (
    <div style={{ width: "min(960px, 92vw)" }}>
      <DataTable<AgentRow>
        columns={COLUMNS}
        rows={[]}
        getRowId={(row) => row.id}
        caption="Agents"
        empty={
          <div>
            <p>
              <strong>No agents yet.</strong> Create your first agent to get started.
            </p>
            <Button variant="primary" size="large">
              Create agent
            </Button>
          </div>
        }
      />
    </div>
  ),
};

export const NoResults: Story = {
  render: () => (
    <div style={{ width: "min(960px, 92vw)" }}>
      <DataTable<AgentRow>
        columns={COLUMNS}
        rows={[]}
        getRowId={(row) => row.id}
        caption="Agents"
        hasActiveFilters
        noResults={
          <div>
            <p>No agents match these filters.</p>
            <Button variant="plain">Clear filters</Button>
          </div>
        }
      />
    </div>
  ),
};

export const ErrorState: Story = {
  render: () => (
    <div style={{ width: "min(960px, 92vw)" }}>
      <DataTable<AgentRow>
        columns={COLUMNS}
        rows={[]}
        getRowId={(row) => row.id}
        caption="Agents"
        error={
          <div>
            <p>
              <strong>Could not load agents.</strong> Check your connection and try again.
            </p>
            <Button variant="secondary">Retry</Button>
          </div>
        }
      />
    </div>
  ),
};

export const DarkCompact: Story = {
  render: () => (
    <div
      className="dark"
      style={{
        background: "var(--bg)",
        color: "var(--text)",
        padding: 24,
        borderRadius: 16,
        width: "min(1040px, 96vw)",
      }}
    >
      <TableDemo density="compact" />
    </div>
  ),
};
