"use client";

import { useParams } from "next/navigation";
import { CollectionList, useCollectionAgents } from "@/components/domain/CollectionList";

export default function CategoryPage() {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? "";
  const { items, categories, loading, error, refetch } = useCollectionAgents(slug, "category");
  const title =
    categories.find((c) => c.toLowerCase().replace(/[^a-z0-9]+/g, "-") === slug) ??
    slug.replace(/-/g, " ");
  return (
    <CollectionList
      title={title}
      items={items}
      loading={loading}
      error={error}
      onRetry={() => void refetch()}
      categoryChips={categories}
      activeCategory={slug}
    />
  );
}
