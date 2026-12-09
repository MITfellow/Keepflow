import * as React from "react";
import { StatusDot, type StatusTone } from "./Badge";

export interface StatusTimelineStage {
  id: string;
  /** Status word(s), e.g. "In review" or "Live — rolling out 40%". */
  label: string;
  tone?: StatusTone;
  pulsing?: boolean;
  /** ISO timestamp for <time dateTime>. */
  at?: string;
  /** Display timestamp (locale-formatted by the caller). Defaults to `at`. */
  atLabel?: string;
  /** Relative label, e.g. "2h ago" (absolute time stays available on hover/focus). */
  relativeLabel?: string;
  /** Actor role or name (role, not raw id, unless self — 11-ux §8). */
  actor?: string;
  /** Plain-language note/reason, always visible when present. */
  explanation?: string;
  /** Expandable detail shown behind <details> (diff echoes, scan summary…). */
  detail?: React.ReactNode;
}

export interface StatusTimelineProps {
  stages: readonly StatusTimelineStage[];
  className?: string;
}

/**
 * Vertical status timeline (release page, review console, tickets).
 * Append-only by contract: corrections are new entries, never edits —
 * callers append stages instead of mutating past ones.
 */
export function StatusTimeline({ stages, className }: StatusTimelineProps) {
  return (
    <ol className={className ? `ui-timeline ${className}` : "ui-timeline"}>
      {stages.map((stage) => (
        <li key={stage.id} className="ui-timeline-item">
          <span aria-hidden className="ui-timeline-marker">
            <StatusDot tone={stage.tone ?? "neutral"} pulsing={stage.pulsing} />
          </span>
          <p className="ui-timeline-label">
            {stage.label}
            {stage.actor ? <span className="ui-timeline-actor"> by {stage.actor}</span> : null}
          </p>
          {stage.atLabel || stage.at || stage.relativeLabel ? (
            <p className="ui-timeline-meta">
              {stage.at ? (
                <time dateTime={stage.at}>{stage.atLabel ?? stage.at}</time>
              ) : (
                <span>{stage.atLabel}</span>
              )}
              {stage.relativeLabel ? ` · ${stage.relativeLabel}` : ""}
            </p>
          ) : null}
          {stage.explanation ? (
            <p className="ui-timeline-explanation">{stage.explanation}</p>
          ) : null}
          {stage.detail ? (
            <details className="ui-timeline-detail">
              <summary>Details</summary>
              <div>{stage.detail}</div>
            </details>
          ) : null}
        </li>
      ))}
    </ol>
  );
}
