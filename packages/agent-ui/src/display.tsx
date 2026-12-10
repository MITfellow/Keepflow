import * as React from "react";
import {
  Badge,
  DataTable as UiDataTable,
  ProgressBar as UiProgressBar,
  StatusTimeline,
  type DataTableColumn,
  type StatusTone,
} from "@agentstore/ui";
import type { ArtifactResolution, ChartKindView } from "./types";
import { boundText, formatCellValue, formatMinorUnits, isSafeHref } from "./utils";

/**
 * Display-only S-UI components (no host callbacks). All agent-authored
 * text renders as React text nodes; lists/text are bounded at render
 * time. Interactive components live in ./interactive.tsx.
 */

const MAX_CODE_CHARS = 20_000;
const MAX_DIFF_LINES = 500;
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLUMNS = 12;
const MAX_LIST_ITEMS = 100;
const MAX_CHART_POINTS = 50;
const MAX_ARTIFACT_TEXT_CHARS = 20_000;
const MAX_ARTIFACT_DATA_URL_CHARS = 3_000_000;

/* ------------------------------------------------------------------ */
/* CodeBlock                                                          */
/* ------------------------------------------------------------------ */

export interface CodeBlockProps {
  code: string;
  language?: string | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

export function CodeBlock({ code, language, id, className }: CodeBlockProps) {
  const { text, truncated } = boundText(code, MAX_CODE_CHARS);
  return (
    <div id={id} className={className ? `asui ${className}` : "asui"}>
      <pre className="asui-code" data-language={language}>
        <code>{text}</code>
      </pre>
      {truncated ? <p className="asui-truncated-note">Code truncated for display.</p> : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* CodeDiff                                                           */
/* ------------------------------------------------------------------ */

export interface CodeDiffProps {
  /** Unified-diff text (wire schema prop). */
  diff?: string | undefined;
  /** Alternative host API: compute a simple line diff from before/after. */
  before?: string | undefined;
  after?: string | undefined;
  language?: string | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

interface DiffLine {
  kind: "context" | "add" | "del" | "meta";
  text: string;
}

function diffLinesFromText(diff: string): DiffLine[] {
  return diff.split("\n").map((line) => {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) {
      return { kind: "meta", text: line };
    }
    if (line.startsWith("+")) return { kind: "add", text: line };
    if (line.startsWith("-")) return { kind: "del", text: line };
    return { kind: "context", text: line };
  });
}

/** Simple LCS line diff (bounded input; no diff library). */
function diffLinesFromBeforeAfter(before: string, after: string): DiffLine[] {
  const a = before.split("\n").slice(0, 400);
  const b = after.split("\n").slice(0, 400);
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp: number[][] = Array.from({ length: rows }, () =>
    new Array<number>(cols).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      const row = dp[i];
      const nextRow = dp[i + 1];
      if (!row || !nextRow) continue;
      row[j] = a[i] === b[j] ? (nextRow[j + 1] ?? 0) + 1 : Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "context", text: a[i] ?? "" });
      i += 1;
      j += 1;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      out.push({ kind: "del", text: `- ${a[i] ?? ""}` });
      i += 1;
    } else {
      out.push({ kind: "add", text: `+ ${b[j] ?? ""}` });
      j += 1;
    }
  }
  while (i < a.length) {
    out.push({ kind: "del", text: `- ${a[i] ?? ""}` });
    i += 1;
  }
  while (j < b.length) {
    out.push({ kind: "add", text: `+ ${b[j] ?? ""}` });
    j += 1;
  }
  return out;
}

export function CodeDiff({ diff, before, after, language, id, className }: CodeDiffProps) {
  const lines = React.useMemo<DiffLine[]>(() => {
    if (typeof before === "string" && typeof after === "string") {
      return diffLinesFromBeforeAfter(before, after);
    }
    return diffLinesFromText(diff ?? "");
  }, [diff, before, after]);
  const visible = lines.slice(0, MAX_DIFF_LINES);
  return (
    <div id={id} className={className ? `asui ${className}` : "asui"}>
      <pre className="asui-code" data-language={language} aria-label="Code changes">
        <code>
          {visible.map((line, index) => (
            <span key={index} className={`asui-diff-line asui-diff-line--${line.kind}`}>
              {line.text}
              {"\n"}
            </span>
          ))}
        </code>
      </pre>
      {lines.length > MAX_DIFF_LINES ? (
        <p className="asui-truncated-note">
          Showing first {MAX_DIFF_LINES} of {lines.length} diff lines.
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Callout                                                            */
/* ------------------------------------------------------------------ */

export type CalloutTone = "info" | "success" | "warning" | "error";

export interface CalloutProps {
  text: string;
  tone?: CalloutTone | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

const CALLOUT_LABEL: Record<CalloutTone, string> = {
  info: "Info",
  success: "Done",
  warning: "Warning",
  error: "Error",
};

export function Callout({ text, tone = "info", id, className }: CalloutProps) {
  return (
    <div
      id={id}
      role={tone === "error" ? "alert" : "note"}
      className={`asui-callout asui-callout--${tone}${className ? ` ${className}` : ""}`}
    >
      <span className="asui-callout-tone">{CALLOUT_LABEL[tone]}:</span> {text}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* MetricCard                                                         */
/* ------------------------------------------------------------------ */

export interface MetricCardProps {
  label: string;
  value: string | number;
  unit?: string | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

export function MetricCard({ label, value, unit, id, className }: MetricCardProps) {
  return (
    <div id={id} className={`asui-metric${className ? ` ${className}` : ""}`}>
      <p className="asui-metric-label">{label}</p>
      <p className="asui-metric-value">
        {String(value)}
        {unit ? <span className="asui-metric-unit"> {unit}</span> : null}
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* DataTable (client-side sortable, bounded)                          */
/* ------------------------------------------------------------------ */

export type DataTableCell = string | number | boolean | null;

export interface DataTableProps {
  columns: string[];
  rows: readonly (readonly DataTableCell[])[];
  caption?: string | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

interface TableRow {
  cells: DataTableCell[];
  orig: number;
}

export function DataTable({ columns, rows, caption, id, className }: DataTableProps) {
  const visibleColumns = React.useMemo(() => columns.slice(0, MAX_TABLE_COLUMNS), [columns]);
  const totalRows = rows.length;
  const baseRows = React.useMemo<TableRow[]>(
    () =>
      rows.slice(0, MAX_TABLE_ROWS).map((cells, orig) => ({
        orig,
        cells: visibleColumns.map((_, i) => cells[i] ?? null),
      })),
    [rows, visibleColumns],
  );
  const [sort, setSort] = React.useState<{ index: number; dir: "asc" | "desc" } | null>(null);

  const sortedRows = React.useMemo<TableRow[]>(() => {
    if (!sort) return baseRows;
    const factor = sort.dir === "asc" ? 1 : -1;
    return [...baseRows].sort((ra, rb) => {
      const a = ra.cells[sort.index] ?? null;
      const b = rb.cells[sort.index] ?? null;
      if (a === null && b === null) return ra.orig - rb.orig;
      if (a === null) return 1;
      if (b === null) return -1;
      if (typeof a === "number" && typeof b === "number") return (a - b) * factor;
      return String(formatCellValue(a)).localeCompare(String(formatCellValue(b))) * factor;
    });
  }, [baseRows, sort]);

  const uiColumns = React.useMemo<DataTableColumn<TableRow>[]>(
    () =>
      visibleColumns.map((header, index) => {
        const numeric = baseRows.every((row) => {
          const cell = row.cells[index];
          return cell === null || typeof cell === "number";
        });
        return {
          id: `c${index}`,
          header,
          sortable: true,
          numeric,
          sortValue: (row: TableRow) => {
            const cell = row.cells[index] ?? null;
            return typeof cell === "number" ? cell : formatCellValue(cell);
          },
          render: (row: TableRow) => formatCellValue(row.cells[index] ?? null),
        };
      }),
    [visibleColumns, baseRows],
  );

  return (
    <div id={id} className={className ? `asui ${className}` : "asui"}>
      <UiDataTable<TableRow>
        columns={uiColumns}
        rows={sortedRows}
        getRowId={(row) => String(row.orig)}
        caption={caption ?? "Agent-provided data table"}
        empty={<p>No rows provided.</p>}
        onSortChange={(next) => {
          if (!next) {
            setSort(null);
            return;
          }
          const index = Number(next.key.replace(/^c/, ""));
          if (Number.isFinite(index)) setSort({ index, dir: next.direction });
        }}
      />
      {totalRows > MAX_TABLE_ROWS ? (
        <p className="asui-truncated-note">
          Showing first {MAX_TABLE_ROWS} of {totalRows} rows.
        </p>
      ) : null}
      {columns.length > MAX_TABLE_COLUMNS ? (
        <p className="asui-truncated-note">
          Showing first {MAX_TABLE_COLUMNS} of {columns.length} columns.
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Chart (inline SVG from a declarative data spec)                    */
/* ------------------------------------------------------------------ */

export interface ChartProps {
  chart_type: ChartKindView;
  /** Renderer-defined payload; see normalizeChartPoints for accepted shapes. */
  data: Record<string, unknown>;
  title?: string | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

interface ChartPoint {
  label: string;
  value: number;
}

function numericValue(entry: unknown): number | undefined {
  if (typeof entry === "number") return Number.isFinite(entry) ? entry : undefined;
  if (entry !== null && typeof entry === "object") {
    const record = entry as Record<string, unknown>;
    for (const key of ["value", "y", "amount", "count"]) {
      const candidate = record[key];
      if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    }
  }
  return undefined;
}

function pointLabel(entry: unknown, index: number): string {
  if (entry !== null && typeof entry === "object") {
    const record = entry as Record<string, unknown>;
    for (const key of ["label", "name", "x", "category"]) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate) return candidate;
      if (typeof candidate === "number") return String(candidate);
    }
  }
  return `Item ${index + 1}`;
}

/**
 * Accepted declarative shapes (renderer-defined per chart_type):
 * - {labels: string[], values: number[]}
 * - {points: [{label|name|x, value|y}]}
 * - {series: [{label?, values|data: number[]}] } (first series)
 * - {values: number[]} / {data: number[]}
 * - {[label: string]: number} records
 * Non-numeric entries are skipped; points are bounded to 50.
 */
function normalizeChartPoints(data: Record<string, unknown>): ChartPoint[] {
  const points: ChartPoint[] = [];
  const push = (entry: unknown, index: number, labelOverride?: string) => {
    const value = numericValue(entry);
    if (value !== undefined) {
      points.push({ label: labelOverride ?? pointLabel(entry, index), value });
    }
  };

  if (Array.isArray(data["values"])) {
    const values = data["values"];
    const labels = Array.isArray(data["labels"]) ? data["labels"] : [];
    values.forEach((entry, index) => {
      const label = labels[index];
      push(entry, index, typeof label === "string" ? label : undefined);
    });
  } else if (Array.isArray(data["points"])) {
    (data["points"] as unknown[]).forEach((entry, index) => push(entry, index));
  } else if (Array.isArray(data["series"]) && (data["series"] as unknown[]).length > 0) {
    const first = (data["series"] as unknown[])[0];
    if (first !== null && typeof first === "object") {
      const series = first as Record<string, unknown>;
      const values = Array.isArray(series["values"])
        ? series["values"]
        : Array.isArray(series["data"])
          ? series["data"]
          : [];
      const labels = Array.isArray(series["labels"]) ? series["labels"] : [];
      (values as unknown[]).forEach((entry, index) => {
        const label = labels[index];
        push(entry, index, typeof label === "string" ? label : undefined);
      });
    }
  } else if (Array.isArray(data["data"])) {
    (data["data"] as unknown[]).forEach((entry, index) => push(entry, index));
  } else {
    Object.entries(data).forEach(([key, entry], index) => push(entry, index, key));
  }
  return points.slice(0, MAX_CHART_POINTS);
}

const CHART_W = 320;
const CHART_H = 160;
const CHART_PAD = { top: 12, right: 8, bottom: 26, left: 8 } as const;

function polar(cx: number, cy: number, r: number, angle: number): [number, number] {
  return [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
}

export function Chart({ chart_type, data, title, id, className }: ChartProps) {
  const points = React.useMemo(() => normalizeChartPoints(data), [data]);
  const heading = title ?? "Chart";
  const summary = `${heading}: ${points.map((p) => `${p.label} ${p.value}`).join(", ").slice(0, 300)}`;

  let svg: React.ReactNode = null;
  if (points.length === 0) {
    svg = <p className="asui-chart-empty">No chart data to display.</p>;
  } else if (chart_type === "pie") {
    const total = points.reduce((sum, p) => sum + Math.max(0, p.value), 0);
    if (total <= 0) {
      svg = <p className="asui-chart-empty">No chart data to display.</p>;
    } else {
      const cx = CHART_W / 2;
      const cy = CHART_H / 2;
      const r = Math.min(CHART_W, CHART_H) / 2 - 10;
      let angle = -Math.PI / 2;
      svg = (
        <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} role="img" aria-label={summary} className="asui-chart-svg">
          {points.map((point, index) => {
            const fraction = Math.max(0, point.value) / total;
            const start = angle;
            const end = angle + fraction * Math.PI * 2;
            angle = end;
            const [x1, y1] = polar(cx, cy, r, start);
            const [x2, y2] = polar(cx, cy, r, end);
            const largeArc = fraction > 0.5 ? 1 : 0;
            const path =
              fraction >= 0.999999
                ? (() => {
                    const [mx, my] = polar(cx, cy, r, start + Math.PI);
                    return `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 1 1 ${mx} ${my} A ${r} ${r} 0 1 1 ${x1} ${y1} Z`;
                  })()
                : `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2} Z`;
            return (
              <path key={index} d={path} className={`asui-chart-slice asui-chart-fill-${index % 5}`}>
                <title>{`${point.label}: ${point.value}`}</title>
              </path>
            );
          })}
        </svg>
      );
    }
  } else {
    const plotW = CHART_W - CHART_PAD.left - CHART_PAD.right;
    const plotH = CHART_H - CHART_PAD.top - CHART_PAD.bottom;
    const values = points.map((p) => p.value);
    const maxValue = Math.max(...values, 0);
    const minValue = chart_type === "bar" ? 0 : Math.min(...values, 0);
    const range = maxValue - minValue || 1;
    const xFor = (index: number) =>
      CHART_PAD.left + (points.length === 1 ? plotW / 2 : (index / (points.length - 1)) * plotW);
    const yFor = (value: number) => CHART_PAD.top + plotH - ((value - minValue) / range) * plotH;
    const baselineY = yFor(minValue);

    if (chart_type === "bar") {
      const step = plotW / points.length;
      const barW = Math.max(2, step * 0.6);
      svg = (
        <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} role="img" aria-label={summary} className="asui-chart-svg">
          <line x1={CHART_PAD.left} y1={baselineY} x2={CHART_PAD.left + plotW} y2={baselineY} className="asui-chart-axis" />
          {points.map((point, index) => {
            const h = Math.max(0, ((point.value - minValue) / range) * plotH);
            const x = CHART_PAD.left + index * step + (step - barW) / 2;
            const y = baselineY - h;
            return (
              <g key={index}>
                <rect x={x} y={y} width={barW} height={h} className={`asui-chart-bar asui-chart-fill-${index % 5}`}>
                  <title>{`${point.label}: ${point.value}`}</title>
                </rect>
                <text x={x + barW / 2} y={CHART_H - 8} textAnchor="middle" className="asui-chart-label">
                  {point.label.slice(0, 10)}
                </text>
              </g>
            );
          })}
        </svg>
      );
    } else {
      const coords = points.map((point, index) => [xFor(index), yFor(point.value)] as const);
      const linePoints = coords.map(([x, y]) => `${x},${y}`).join(" ");
      const areaPoints = `${CHART_PAD.left},${baselineY} ${linePoints} ${CHART_PAD.left + plotW},${baselineY}`;
      svg = (
        <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} role="img" aria-label={summary} className="asui-chart-svg">
          <line x1={CHART_PAD.left} y1={baselineY} x2={CHART_PAD.left + plotW} y2={baselineY} className="asui-chart-axis" />
          {chart_type === "area" ? <polygon points={areaPoints} className="asui-chart-area" /> : null}
          <polyline points={linePoints} fill="none" className="asui-chart-line" />
          {coords.map(([x, y], index) => {
            const point = points[index];
            return (
              <g key={index}>
                <circle cx={x} cy={y} r={2.5} className="asui-chart-dot">
                  <title>{point ? `${point.label}: ${point.value}` : ""}</title>
                </circle>
                {index === 0 || index === points.length - 1 ? (
                  <text x={x} y={CHART_H - 8} textAnchor="middle" className="asui-chart-label">
                    {point ? point.label.slice(0, 10) : ""}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
      );
    }
  }

  return (
    <figure id={id} className={`asui-chart${className ? ` ${className}` : ""}`}>
      <figcaption className="asui-chart-title">{heading}</figcaption>
      {svg}
      {points.length > 0 ? (
        <ul className="asui-chart-legend" aria-label="Chart values">
          {points.map((point, index) => (
            <li key={index}>
              <span aria-hidden className={`asui-chart-swatch asui-chart-fill-${index % 5}`} />
              {point.label}: {point.value}
            </li>
          ))}
        </ul>
      ) : null}
    </figure>
  );
}

/* ------------------------------------------------------------------ */
/* KeyValueList                                                       */
/* ------------------------------------------------------------------ */

export interface KeyValueListProps {
  items: readonly { key: string; value: DataTableCell }[];
  id?: string | undefined;
  className?: string | undefined;
}

export function KeyValueList({ items, id, className }: KeyValueListProps) {
  const visible = items.slice(0, MAX_LIST_ITEMS);
  return (
    <div id={id} className={className ? `asui ${className}` : "asui"}>
      <dl className="asui-kv">
        {visible.map((item, index) => (
          <div key={index} className="asui-kv-row">
            <dt>{item.key}</dt>
            <dd>{formatCellValue(item.value)}</dd>
          </div>
        ))}
      </dl>
      {items.length > MAX_LIST_ITEMS ? (
        <p className="asui-truncated-note">
          Showing first {MAX_LIST_ITEMS} of {items.length} entries.
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* StatusBadge                                                        */
/* ------------------------------------------------------------------ */

export type StatusBadgeTone = "info" | "success" | "warning" | "error" | "neutral";

export interface StatusBadgeProps {
  label: string;
  tone?: StatusBadgeTone | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

const BADGE_TONE: Record<StatusBadgeTone, StatusTone> = {
  info: "info",
  success: "success",
  warning: "warning",
  error: "danger",
  neutral: "neutral",
};

export function StatusBadge({ label, tone = "neutral", id, className }: StatusBadgeProps) {
  return (
    <span id={id} className={className}>
      <Badge tone={BADGE_TONE[tone]}>{label}</Badge>
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* StepTimeline                                                       */
/* ------------------------------------------------------------------ */

export type StepTimelineStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export interface StepTimelineProps {
  steps: readonly { label: string; status: StepTimelineStatus; detail?: string | undefined }[];
  id?: string | undefined;
  className?: string | undefined;
}

const STEP_STATUS_META: Record<StepTimelineStatus, { label: string; tone: StatusTone; pulsing?: boolean }> = {
  pending: { label: "Pending", tone: "neutral" },
  running: { label: "Running", tone: "info", pulsing: true },
  completed: { label: "Completed", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

export function StepTimeline({ steps, id, className }: StepTimelineProps) {
  const visible = steps.slice(0, MAX_LIST_ITEMS);
  return (
    <div id={id} className={className ? `asui ${className}` : "asui"}>
      <StatusTimeline
        className={className}
        stages={visible.map((step, index) => {
          const meta = STEP_STATUS_META[step.status];
          return {
            id: `asui-step-${index}`,
            label: `${step.label} — ${meta.label}`,
            tone: meta.tone,
            pulsing: meta.pulsing,
            detail: step.detail ? <p>{step.detail}</p> : undefined,
          };
        })}
      />
      {steps.length > MAX_LIST_ITEMS ? (
        <p className="asui-truncated-note">
          Showing first {MAX_LIST_ITEMS} of {steps.length} steps.
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* ProgressBar                                                        */
/* ------------------------------------------------------------------ */

export interface ProgressBarProps {
  value: number;
  label?: string | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

export function ProgressBar({ value, label, id, className }: ProgressBarProps) {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));
  return (
    <div id={id} className={className ? `asui ${className}` : "asui"}>
      <UiProgressBar value={clamped} label={label ?? "Progress"} className={className} />
      <p className="asui-progress-value">{Math.round(clamped)}%</p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* ArtifactPreview                                                    */
/* ------------------------------------------------------------------ */

export interface ArtifactPreviewProps {
  artifact_id: string;
  media_type?: string | undefined;
  name?: string | undefined;
  /** Host-resolved content; without it only metadata is shown. */
  resolved?: ArtifactResolution | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

function inferMediaType(name: string | undefined, declared: string | undefined): string | undefined {
  if (declared) return declared;
  if (!name) return undefined;
  const ext = name.toLowerCase().split(".").pop() ?? "";
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "pdf":
      return "application/pdf";
    case "json":
      return "application/json";
    case "csv":
      return "text/csv";
    case "md":
      return "text/markdown";
    case "txt":
      return "text/plain";
    default:
      return undefined;
  }
}

const IMAGE_DATA_URL_RE = /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/;

export function ArtifactPreview({
  artifact_id,
  media_type,
  name,
  resolved,
  id,
  className,
}: ArtifactPreviewProps) {
  const displayName = name ?? artifact_id;
  const mediaType = inferMediaType(name, resolved?.mediaType ?? media_type);
  const isImage = mediaType?.startsWith("image/") ?? false;
  const isPdf = mediaType === "application/pdf";
  const isJson = mediaType === "application/json";
  const isText =
    (mediaType?.startsWith("text/") ?? false) || isJson || resolved?.text !== undefined;

  const dataUrl = resolved?.dataUrl;
  const showImage =
    isImage &&
    typeof dataUrl === "string" &&
    dataUrl.length <= MAX_ARTIFACT_DATA_URL_CHARS &&
    IMAGE_DATA_URL_RE.test(dataUrl);

  let textPreview: string | undefined;
  let textTruncated = false;
  if (resolved?.text !== undefined && isText && !showImage) {
    let raw = resolved.text;
    if (isJson) {
      try {
        raw = JSON.stringify(JSON.parse(raw) as unknown, null, 2);
      } catch {
        raw = resolved.text;
      }
    }
    const bounded = boundText(raw, MAX_ARTIFACT_TEXT_CHARS);
    textPreview = bounded.text;
    textTruncated = bounded.truncated;
  }

  const pdfHref = isPdf && isSafeHref(resolved?.href) ? resolved.href : undefined;
  const downloadHref =
    (isSafeHref(resolved?.downloadHref) ? resolved.downloadHref : undefined) ??
    (!isPdf && isSafeHref(resolved?.href) && !showImage ? resolved.href : undefined);
  const openHref =
    !isPdf && !showImage && !textPreview && isSafeHref(resolved?.href)
      ? resolved.href
      : undefined;

  const hasPreview = showImage || textPreview !== undefined || pdfHref !== undefined;

  return (
    <figure id={id} className={`asui-artifact${className ? ` ${className}` : ""}`}>
      <figcaption className="asui-artifact-name">{displayName}</figcaption>
      {showImage && dataUrl ? (
        // Host-supplied base64 image data URL only; never agent-fetched.
        <img src={dataUrl} alt={displayName} className="asui-artifact-image" />
      ) : null}
      {textPreview !== undefined ? (
        <>
          <pre className="asui-code" aria-label={`Preview of ${displayName}`}>
            <code>{textPreview}</code>
          </pre>
          {textTruncated ? (
            <p className="asui-truncated-note">Preview truncated for display.</p>
          ) : null}
        </>
      ) : null}
      {pdfHref ? (
        <p>
          <a href={pdfHref} target="_blank" rel="noreferrer noopener">
            Open PDF: {displayName}
          </a>
        </p>
      ) : null}
      {openHref ? (
        <p>
          <a href={openHref} target="_blank" rel="noreferrer noopener">
            Open artifact: {displayName}
          </a>
        </p>
      ) : null}
      {downloadHref ? (
        <p>
          <a href={downloadHref} download>
            Download {displayName}
          </a>
        </p>
      ) : null}
      {!hasPreview && !downloadHref && !openHref ? (
        <p className="asui-artifact-note">
          Preview unavailable in this view. Only the artifact reference is shown.
        </p>
      ) : null}
      <dl className="asui-kv asui-artifact-meta">
        <div className="asui-kv-row">
          <dt>Artifact ID</dt>
          <dd>{artifact_id}</dd>
        </div>
        <div className="asui-kv-row">
          <dt>Type</dt>
          <dd>{mediaType ?? "Unknown"}</dd>
        </div>
      </dl>
    </figure>
  );
}

/* ------------------------------------------------------------------ */
/* CostSummary                                                        */
/* ------------------------------------------------------------------ */

export interface CostSummaryProps {
  amount_minor: number;
  currency: string;
  label?: string | undefined;
  id?: string | undefined;
  className?: string | undefined;
}

export function CostSummary({ amount_minor, currency, label, id, className }: CostSummaryProps) {
  return (
    <div id={id} className={`asui-metric${className ? ` ${className}` : ""}`}>
      <p className="asui-metric-label">{label ?? "Cost"}</p>
      <p className="asui-metric-value">{formatMinorUnits(amount_minor, currency)}</p>
    </div>
  );
}
