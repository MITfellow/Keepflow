import { EmptyState } from "@/components/EmptyState";

export default function FinancePage() {
  return (
    <EmptyState
      title="Finance"
      description="No finance account is connected yet. Earnings, payouts, and tax pages will show your organization's money here once billing connects — in test mode until a real payout provider is approved."
      actionHref="/join"
      actionLabel="Get started"
    />
  );
}
