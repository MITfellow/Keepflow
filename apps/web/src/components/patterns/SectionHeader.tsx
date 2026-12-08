"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { CaretRight } from "phosphor-react";
import { cn } from "@/lib/cn";

/** Section header (brief §7.6): Title 2 + optional description + plain See All. */
export function SectionHeader({
  title,
  description,
  seeAllHref,
  first,
}: {
  title: string;
  description?: string;
  seeAllHref?: string;
  first?: boolean;
}) {
  const t = useTranslations("common");
  return (
    <div
      className={cn(
        "mb-4 flex items-end justify-between gap-4",
        !first && "border-t border-line pt-8",
      )}
    >
      <div className="min-w-0">
        <h2 className="type-title-2">{title}</h2>
        {description ? (
          <p className="type-subhead mt-0.5 text-ink-2">{description}</p>
        ) : null}
      </div>
      {seeAllHref ? (
        <Link
          href={seeAllHref}
          className="type-subhead inline-flex shrink-0 items-center gap-0.5 font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
        >
          {t("seeAll")}
          <CaretRight size={14} weight="bold" aria-hidden />
        </Link>
      ) : null}
    </div>
  );
}
