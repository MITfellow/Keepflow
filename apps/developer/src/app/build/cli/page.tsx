import { EmptyState } from "@/components/EmptyState";

export default function CliPage() {
  return (
    <EmptyState
      title="CLI and tokens"
      description="No API tokens yet. Tokens let the command-line tool act for your organization; each one is scoped, shown once when created, and revocable here."
      disabledActionLabel="Create token"
      disabledReason="Available after you join an organization."
    />
  );
}
