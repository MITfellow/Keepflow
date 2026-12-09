import { EmptyState } from "@/components/EmptyState";

export default function ReviewsPage() {
  return (
    <EmptyState
      title="Reviews"
      description="No reviews yet. Reviews of your published agents will appear here once your agents are live in the store."
      actionHref="/join"
      actionLabel="Get started"
    />
  );
}
