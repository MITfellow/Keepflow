/**
 * Shared D0 placeholder body: one h1 per screen, honest empty-state copy,
 * and a single primary action that either links to /join or is disabled
 * with its reason stated. No fabricated numbers, ever.
 * Swap point: replace with the packages/ui EmptyState when it lands (D0
 * tranche) — props are intentionally the minimal shell contract.
 */
export interface EmptyStateProps {
  title: string;
  description: string;
  /** Primary action as a real link (use for /join steps). */
  actionHref?: string;
  actionLabel?: string;
  /** Primary action shown disabled with a reason (not-built-yet areas). */
  disabledActionLabel?: string;
  disabledReason?: string;
}

export function EmptyState({
  title,
  description,
  actionHref,
  actionLabel,
  disabledActionLabel,
  disabledReason,
}: EmptyStateProps) {
  return (
    <section className="empty-state" aria-labelledby="page-title">
      <h1 id="page-title">{title}</h1>
      <p className="empty-state-text">{description}</p>
      {actionHref && actionLabel ? (
        <p>
          <a className="button button-primary" href={actionHref}>
            {actionLabel}
          </a>
        </p>
      ) : null}
      {disabledActionLabel ? (
        <div>
          <button type="button" className="button button-primary" disabled>
            {disabledActionLabel}
          </button>
          {disabledReason ? (
            <p className="action-reason">{disabledReason}</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
