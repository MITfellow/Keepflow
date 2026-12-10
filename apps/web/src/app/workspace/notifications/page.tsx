"use client";

import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { Bell, Warning } from "phosphor-react";
import { useNotifications } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { api } from "@/lib/api/client";
import { formatRelative } from "@/lib/format";
import { cn } from "@/lib/cn";

/** Notifications (brief §9.16): unread markers, mark-all-read, settings link. */
export default function NotificationsPage() {
  const queryClient = useQueryClient();
  const notifications = useNotifications();
  const items = notifications.data?.items ?? [];
  const unread = items.filter((n) => !n.read).length;

  return (
    <>
      <PageHeader title="Notifications" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="type-subhead text-ink-2" aria-live="polite">
          {unread > 0 ? `${unread} unread` : "All caught up"}
        </p>
        {unread > 0 ? (
          <Button
            variant="plain"
            size="small"
            onClick={async () => {
              await api.markRead().catch(() => undefined);
              void queryClient.invalidateQueries({ queryKey: ["notifications"] });
            }}
          >
            Mark all read
          </Button>
        ) : null}
      </div>

      {notifications.isLoading ? (
        <div aria-hidden className="mt-6 flex flex-col gap-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-16 w-full rounded-lg" />
          ))}
        </div>
      ) : notifications.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Notifications could not load"
          body="Check your connection and try again."
          action={<Button variant="tonal" onClick={() => void notifications.refetch()}>Retry</Button>}
        />
      ) : items.length === 0 ? (
        <StateBlock
          icon={<Bell size={64} weight="light" aria-hidden />}
          title="No notifications"
          body="Approvals, completions, and updates will appear here."
        />
      ) : (
        <ul className="mt-4 divide-y divide-line rounded-xl border border-line">
          {items.map((n) => (
            <li key={n.id} className="flex items-start gap-3 px-4 py-3">
              <span
                aria-hidden
                className={cn(
                  "mt-1.5 block h-2 w-2 shrink-0 rounded-full",
                  n.read ? "bg-surface-3" : "bg-accent",
                )}
              />
              <span className="min-w-0 flex-1">
                <span className={cn("type-headline block", n.read && "font-normal text-ink-2")}>
                  {n.title}
                </span>
                <span className="type-subhead block text-ink-2">{n.body}</span>
                <span className="type-footnote block text-ink-2">{formatRelative(n.at)}</span>
              </span>
              {n.runId ? (
                <Link
                  href={`/runs/${n.runId}`}
                  className="type-subhead inline-flex min-h-11 shrink-0 items-center px-2 font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
                >
                  Open
                </Link>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <p className="type-footnote mt-6 text-ink-2">
        Control what reaches you in{" "}
        <Link href="/workspace/settings" className="font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
          Notification settings
        </Link>
        .
      </p>
    </>
  );
}
