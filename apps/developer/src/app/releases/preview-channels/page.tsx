import { EmptyState } from "@/components/EmptyState";

export default function PreviewChannelsPage() {
  return (
    <EmptyState
      title="Preview channels"
      description="No preview channels yet. Preview channels let named testers try a pinned version before it is published; they will be created here."
      disabledActionLabel="Create preview channel"
      disabledReason="Available after you have an agent in an organization."
    />
  );
}
