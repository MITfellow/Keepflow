import { EmptyState } from "@/components/EmptyState";

export default function SettingsPage() {
  return (
    <EmptyState
      title="Settings"
      description="No organization settings yet. General settings, members, security, and notifications for your organization will live here."
      actionHref="/join"
      actionLabel="Get started"
    />
  );
}
