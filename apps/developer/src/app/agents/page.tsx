import { EmptyState } from "@/components/EmptyState";

export default function AgentsPage() {
  return (
    <EmptyState
      title="Agents"
      description="You have no agents yet. Agents you create for your organization will appear here once accounts and organizations connect."
      actionHref="/join"
      actionLabel="Get started"
    />
  );
}
