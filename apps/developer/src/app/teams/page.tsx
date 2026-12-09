import { EmptyState } from "@/components/EmptyState";

export default function TeamsPage() {
  return (
    <EmptyState
      title="Teams"
      description="You are not in any team yet. Agent teams you belong to will appear here once organizations connect."
      actionHref="/join"
      actionLabel="Get started"
    />
  );
}
