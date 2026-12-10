"use client";

import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { Heart, Warning } from "phosphor-react";
import { useWishlist } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { AgentRow } from "@/components/domain/AgentRow";
import { api } from "@/lib/api/client";

/** Wishlist (brief §9.16): saved agents, removable in place. */
export default function WishlistPage() {
  const queryClient = useQueryClient();
  const wishlist = useWishlist();
  const items = wishlist.data ?? [];

  return (
    <>
      <PageHeader title="Wishlist" />
      {wishlist.isLoading ? (
        <div aria-hidden className="mt-4 flex flex-col gap-4">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex items-center gap-4">
              <Skeleton className="h-16 w-16 rounded-xl" />
              <div className="flex flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-4 w-2/3" />
              </div>
            </div>
          ))}
        </div>
      ) : wishlist.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Wishlist could not load"
          body="Check your connection and try again."
          action={<Button variant="tonal" onClick={() => void wishlist.refetch()}>Retry</Button>}
        />
      ) : items.length === 0 ? (
        <StateBlock
          icon={<Heart size={64} weight="light" aria-hidden />}
          title="Nothing saved yet"
          body="Tap Add to Wishlist on any agent to keep it here for later."
          action={
            <Button asChild variant="tonal">
              <Link href="/agents">Browse agents</Link>
            </Button>
          }
        />
      ) : (
        <div className="mt-2">
          {items.map((agent, i) => (
            <div key={agent.id} className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <AgentRow agent={agent} showHairline={i < items.length - 1} />
              </div>
              <Button
                variant="plain"
                size="small"
                className="mt-4 shrink-0"
                onClick={async () => {
                  await api.removeWishlist(agent.slug).catch(() => undefined);
                  void queryClient.invalidateQueries({ queryKey: ["wishlist"] });
                }}
              >
                Remove
              </Button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
