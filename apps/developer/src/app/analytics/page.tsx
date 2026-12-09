import { EmptyState } from "@/components/EmptyState";

export default function AnalyticsPage() {
  return (
    <EmptyState
      title="Analytics"
      description="Not enough data yet. Connect an agent to see insights — charts and numbers appear here only after real runs are recorded, always with a sample size and date."
      actionHref="/join"
      actionLabel="Get started"
    />
  );
}
