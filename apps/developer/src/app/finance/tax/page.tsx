import { EmptyState } from "@/components/EmptyState";

export default function TaxPage() {
  return (
    <EmptyState
      title="Tax"
      description="No tax profile is set up yet. Your legal entity and tax details will be collected here before any real payout can be made."
      disabledActionLabel="Save tax profile"
      disabledReason="Available after your organization connects finance."
    />
  );
}
