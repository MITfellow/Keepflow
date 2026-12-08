/** Intl formatters (brief §10): numbers, currency, dates, plurals always localized. */

export function formatMoney(minor: number, currency = "USD", locale = "en"): string {
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    minimumFractionDigits: minor % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(minor / 100);
}

export function formatCount(n: number, locale = "en"): string {
  return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

export function formatNumber(n: number, locale = "en"): string {
  return new Intl.NumberFormat(locale).format(n);
}

export function formatRelative(iso: string, locale = "en"): string {
  const then = new Date(iso).getTime();
  const diffSec = Math.floor((Date.now() - then) / 1000);
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  // Small clock skew (fixtures use a fixed seed time): near-future reads as now.
  if (diffSec < 0 && diffSec > -3600) return rtf.format(0, "second");
  if (diffSec < 60) return rtf.format(-Math.max(0, diffSec), "second");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return rtf.format(-diffMin, "minute");
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return rtf.format(-diffHr, "hour");
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return rtf.format(-diffDay, "day");
  const diffMo = Math.floor(diffDay / 30);
  if (diffMo < 12) return rtf.format(-diffMo, "month");
  return rtf.format(-Math.floor(diffMo / 12), "year");
}

export function formatExactDate(iso: string, locale = "en"): string {
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(new Date(iso));
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${m}m ${rem}s` : `${m}m`;
}

export function formatRating(rating: number | null): string {
  return rating === null ? "—" : rating.toFixed(1);
}
