import { EmptyState } from "@/components/EmptyState";

export default function PayoutsPage() {
  return (
    <EmptyState
      title="Payouts"
      description="No payouts yet. Scheduled and completed payouts will be listed here with a plain-language status for each one."
      disabledActionLabel="View payouts"
      disabledReason="Available after earnings exist for your organization."
    />
  );
}
