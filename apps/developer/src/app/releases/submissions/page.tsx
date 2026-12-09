import { EmptyState } from "@/components/EmptyState";

export default function SubmissionsPage() {
  return (
    <EmptyState
      title="Submissions"
      description="No submissions yet. Versions you submit for review will be listed here with their plain-language status."
      actionHref="/join"
      actionLabel="Get started"
    />
  );
}
