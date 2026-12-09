import * as React from "react";
import { Skeleton } from "./Progress";
import { cx } from "./lib/cx";

export type SortDirection = "asc" | "desc";

export interface SortState {
  key: string;
  direction: SortDirection;
}

export interface DataTableColumn<T> {
  id: string;
  header: React.ReactNode;
  render: (row: T) => React.ReactNode;
  sortable?: boolean;
  /**
   * Comparable value used by callers to sort client-side (or to document
   * the server sort key). The table itself never reorders rows: portal
   * tables are server-sorted (sort lives in the URL, 11-ux §6.8), so
   * `rows` must already reflect `sort`. Stories sort with this accessor.
   */
  sortValue?: (row: T) => string | number;
  /** Right-aligned tabular numerals (amounts, counts, rates). */
  numeric?: boolean;
  align?: "start" | "center" | "end";
}

export type DataTableDensity = "comfortable" | "compact";

export interface DataTableProps<T> {
  columns: readonly DataTableColumn<T>[];
  rows: readonly T[];
  getRowId: (row: T) => string;
  caption?: string;
  ariaLabel?: string;
  /** Density per 11-ux §4. Rendered as data-density on the wrapper. */
  density?: DataTableDensity;
  /** Controlled sort. Omit for uncontrolled (seeded by defaultSort). */
  sort?: SortState | null;
  defaultSort?: SortState | null;
  onSortChange?: (next: SortState | null) => void;
  loading?: boolean;
  loadingRowCount?: number;
  /** Error slot (what happened + Retry). Takes precedence over the table. */
  error?: React.ReactNode;
  /** Shown when there is no data at all (no filters active). */
  empty?: React.ReactNode;
  /** Shown when filters are active but match nothing. Distinct from empty (§6). */
  noResults?: React.ReactNode;
  hasActiveFilters?: boolean;
  className?: string;
}

/**
 * DataTable (11-ux §6, Stage 1 subset): sticky header, sortable columns
 * with aria-sort cycling asc → desc → default, tabular numeric columns,
 * density via data-density, and loading/empty/no-results/error slots.
 * Column chooser, resizing, bulk selection, pagination/virtualization,
 * and export (§6.2/6.3/6.7/6.11/6.12) are Stage 2 follow-ups — see README.
 * Rows are rendered in the order given; sorting is the caller's job.
 */
export function DataTable<T>({
  columns,
  rows,
  getRowId,
  caption,
  ariaLabel,
  density = "comfortable",
  sort,
  defaultSort,
  onSortChange,
  loading = false,
  loadingRowCount = 5,
  error,
  empty,
  noResults,
  hasActiveFilters = false,
  className,
}: DataTableProps<T>) {
  const [internalSort, setInternalSort] = React.useState<SortState | null>(defaultSort ?? null);
  const activeSort = sort !== undefined ? sort : internalSort;

  const handleSort = (key: string) => {
    let next: SortState | null;
    if (!activeSort || activeSort.key !== key) {
      next = { key, direction: "asc" };
    } else if (activeSort.direction === "asc") {
      next = { key, direction: "desc" };
    } else {
      next = null;
    }
    if (sort === undefined) setInternalSort(next);
    onSortChange?.(next);
  };

  const headerFor = (column: DataTableColumn<T>): React.ReactNode => {
    if (!column.sortable) return column.header;
    const isActive = activeSort?.key === column.id;
    const icon = !isActive ? "↕" : activeSort.direction === "asc" ? "▲" : "▼";
    const label =
      typeof column.header === "string" ? column.header : column.id;
    return (
      <button
        type="button"
        className="ui-table__sort"
        onClick={() => handleSort(column.id)}
        aria-label={`Sort by ${label}`}
      >
        <span>{column.header}</span>
        <span aria-hidden className={cx("ui-table__sort-icon", isActive && "ui-table__sort-icon--active")}>
          {icon}
        </span>
      </button>
    );
  };

  const alignClass = (column: DataTableColumn<T>): string | undefined =>
    cx(
      column.numeric && "ui-table__numeric",
      column.align === "center" && "ui-table__align-center",
      column.align === "end" && "ui-table__align-end",
    ) || undefined;

  const renderHeaderRow = (busy: boolean) => (
    <thead>
      <tr>
        {columns.map((column) => (
          <th
            key={column.id}
            scope="col"
            aria-sort={
              column.sortable
                ? activeSort?.key === column.id
                  ? activeSort.direction === "asc"
                    ? "ascending"
                    : "descending"
                  : "none"
                : undefined
            }
            className={alignClass(column)}
          >
            {busy || !column.sortable ? column.header : headerFor(column)}
          </th>
        ))}
      </tr>
    </thead>
  );

  if (error) {
    return (
      <div role="alert" className={cx("ui-table-state", className)}>
        {error}
      </div>
    );
  }

  if (!loading && rows.length === 0) {
    const slot = hasActiveFilters ? (noResults ?? empty) : empty;
    const fallback = hasActiveFilters
      ? "No results match these filters. Try clearing filters."
      : "No items yet.";
    return (
      <div className={cx("ui-table-state", className)}>
        {slot ?? <p>{fallback}</p>}
      </div>
    );
  }

  const rowCount = Math.max(1, Math.min(20, loadingRowCount));

  return (
    <div className={cx("ui-table-wrap", className)} data-density={density}>
      <table className="ui-table" aria-busy={loading || undefined} aria-label={ariaLabel}>
        {caption ? <caption className="ui-visually-hidden">{caption}</caption> : null}
        {renderHeaderRow(loading)}
        <tbody>
          {loading
            ? Array.from({ length: rowCount }, (_, rowIndex) => (
                <tr key={`skeleton-${rowIndex}`}>
                  {columns.map((column) => (
                    <td key={column.id} className={alignClass(column)}>
                      <Skeleton className="ui-table__cell-skeleton" />
                    </td>
                  ))}
                </tr>
              ))
            : rows.map((row) => (
                <tr key={getRowId(row)}>
                  {columns.map((column) => (
                    <td key={column.id} className={alignClass(column)}>
                      {column.render(row)}
                    </td>
                  ))}
                </tr>
              ))}
        </tbody>
      </table>
    </div>
  );
}
