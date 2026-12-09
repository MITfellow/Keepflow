import { EmptyState } from "@/components/EmptyState";

export default function SupportPage() {
  return (
    <EmptyState
      title="Support"
      description="Your support inbox is empty. Conversations from people using your agents will appear here once your agents are live."
      actionHref="/join"
      actionLabel="Get started"
    />
  );
}
