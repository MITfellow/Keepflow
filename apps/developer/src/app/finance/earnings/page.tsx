import { EmptyState } from "@/components/EmptyState";

export default function EarningsPage() {
  return (
    <EmptyState
      title="Earnings"
      description="No earnings to show yet. Earnings are calculated from logged sales and will appear here with their period and date once a paid agent is connected."
      disabledActionLabel="View earnings"
      disabledReason="Available after you connect a paid agent."
    />
  );
}
