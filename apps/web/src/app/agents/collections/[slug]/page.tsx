"use client";

import { useParams } from "next/navigation";
import { CollectionList, useCollectionAgents } from "@/components/domain/CollectionList";

const TITLES: Record<string, string> = {
  favorites: "Our Favorites",
  verified: "Verified by AgentStore",
  "editors-choice": "Editors' Choice",
  free: "Free Agents",
  new: "New Agents",
  paid: "Top Paid Agents",
  "per-task": "Pay-Per-Task Picks",
  success: "Highest Success Rate",
  fastest: "Fastest Agents",
  cheapest: "Lowest Cost Per Task",
  gems: "Hidden Gems",
};

export default function CollectionPage() {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? "";
  const { items, loading, error, refetch } = useCollectionAgents(slug, "collection");
  return (
    <CollectionList
      title={TITLES[slug] ?? "Collection"}
      items={items}
      loading={loading}
      error={error}
      onRetry={() => void refetch()}
    />
  );
}
