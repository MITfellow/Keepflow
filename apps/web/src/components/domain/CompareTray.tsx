"use client";

import Link from "next/link";
import { X } from "phosphor-react";
import { useCompareStore } from "@/lib/compare-store";
import { useAgents } from "@/lib/api/hooks";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { Button } from "@/components/ui/Button";

/**
 * Compare tray (brief §9.6): floating pill with up to three avatars and
 * a Compare button; persists across pages until cleared.
 */
export function CompareTray() {
  const slugs = useCompareStore((s) => s.slugs);
  const clear = useCompareStore((s) => s.clear);
  const remove = useCompareStore((s) => s.remove);
  const agents = useAgents({ limit: 50 });

  if (slugs.length === 0) return null;
  const bySlug = new Map((agents.data?.items ?? []).map((a) => [a.slug, a]));

  return (
    <div
      role="region"
      aria-label="Compare tray"
      className="fixed right-0 bottom-16 left-0 z-toast flex justify-center px-4 md:right-auto md:bottom-6 md:left-auto md:justify-end md:pr-6"
    >
      <div className="flex items-center gap-2 rounded-pill bg-bar py-2 pr-2 pl-3 shadow-e3 backdrop-blur-xl" style={{ backdropFilter: "blur(20px) saturate(180%)" }}>
        <div className="flex -space-x-2">
          {slugs.map((slug) => {
            const agent = bySlug.get(slug);
            return (
              <span key={slug} className="relative">
                <AgentAvatar agentId={agent?.avatarSeed ?? slug} size={28} />
                <button
                  type="button"
                  aria-label={`Remove ${agent?.name ?? slug} from compare`}
                  onClick={() => remove(slug)}
                  className="absolute -top-2 -right-2 flex h-11 w-11 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-accent"
                >
                  {/* 44px hit area; the visible badge stays 16px. */}
                  <span aria-hidden className="flex h-4 w-4 items-center justify-center rounded-full bg-ink text-bg">
                    <X size={10} weight="bold" aria-hidden />
                  </span>
                </button>
              </span>
            );
          })}
        </div>
        <Button asChild variant="primary" size="small">
          <Link href={`/compare?ids=${slugs.join(",")}`}>Compare</Link>
        </Button>
        <button
          type="button"
          onClick={clear}
          aria-label="Clear compare tray"
          className="flex h-11 w-11 items-center justify-center rounded-full text-ink-2 hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
        >
          <X size={16} aria-hidden />
        </button>
      </div>
    </div>
  );
}
