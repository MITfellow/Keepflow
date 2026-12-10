import { EmptyState } from "@/components/EmptyState";

export default function BuildPage() {
  return (
    <EmptyState
      title="Build"
      description="Nothing to build yet. The CLI, API tokens, webhooks, and Studio will be reachable from here once releases connect."
      actionHref="/join"
      actionLabel="Get started"
    />
  );
}
