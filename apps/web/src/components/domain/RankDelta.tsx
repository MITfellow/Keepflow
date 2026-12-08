import { CaretDown, CaretUp } from "phosphor-react";

/** Rank delta marker: arrow + number in secondary ink, never red/green (§9.14). */
export function RankDelta({ delta }: { delta: number }) {
  if (delta === 0) {
    return (
      <span className="type-footnote text-ink-3" aria-label="No rank change">
        —
      </span>
    );
  }
  const up = delta > 0;
  return (
    <span
      className="inline-flex items-center gap-0.5 type-footnote text-ink-2 tabular-nums"
      aria-label={up ? `Up ${delta} places` : `Down ${Math.abs(delta)} places`}
    >
      {up ? (
        <CaretUp size={12} weight="bold" aria-hidden />
      ) : (
        <CaretDown size={12} weight="bold" aria-hidden />
      )}
      {Math.abs(delta)}
    </span>
  );
}
