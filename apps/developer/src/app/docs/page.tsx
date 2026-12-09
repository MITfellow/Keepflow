import { EmptyState } from "@/components/EmptyState";

export default function DocsPage() {
  return (
    <EmptyState
      title="Docs"
      description="Developer documentation is not published in this shell yet. Guides for publishing, pricing, payouts, and webhooks will be listed here."
      disabledActionLabel="Browse docs"
      disabledReason="Docs land with the developer guides in a later milestone."
    />
  );
}
