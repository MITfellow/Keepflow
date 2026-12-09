import { EmptyState } from "@/components/EmptyState";

export default function ToolsPage() {
  return (
    <EmptyState
      title="Tools"
      description="No tools are connected yet. Tools your agents use will be listed here once you create an agent in an organization."
      actionHref="/join"
      actionLabel="Get started"
    />
  );
}
