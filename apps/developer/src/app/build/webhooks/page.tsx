import { EmptyState } from "@/components/EmptyState";

export default function WebhooksPage() {
  return (
    <EmptyState
      title="Webhooks"
      description="No webhook endpoints yet. Endpoints you add here will receive signed notifications about your releases and sales."
      disabledActionLabel="Add endpoint"
      disabledReason="Available after you join an organization."
    />
  );
}
