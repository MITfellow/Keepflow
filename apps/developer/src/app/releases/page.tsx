import { EmptyState } from "@/components/EmptyState";

export default function ReleasesPage() {
  return (
    <EmptyState
      title="Releases"
      description="No releases yet. Releases for your agents — submissions and preview channels — will appear here once an agent exists for your organization."
      actionHref="/join"
      actionLabel="Get started"
    />
  );
}
