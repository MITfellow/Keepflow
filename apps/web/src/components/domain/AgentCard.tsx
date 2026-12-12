"use client";

import Link from "next/link";
import type { AgentSummary } from "@/lib/api/contract";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { AddButton } from "@/components/ui/AddButton";
import { useToast } from "@/components/ui/Feedback";
import { AgentArt } from "./AgentArt";
import { idleLabelFor } from "./AgentRow";
import { avatarHue } from "@/lib/avatar";
import { cn } from "@/lib/cn";
import * as React from "react";
import dynamic from "next/dynamic";

const InstallSheetForSlug = dynamic(
  () => import("./InstallSheet").then((m) => m.InstallSheetForSlug),
  { ssr: false },
);

/**
 * AgentCard feature card (brief §7.4): media art, editorial label,
 * Title 1 + Subhead, translucent bottom bar with avatar/name/AddButton.
 * Hover lifts to e1 and scales art 1.02 over 400ms (pointer only);
 * pressed scales to 0.98.
 */
export function AgentCard({
  agent,
  label,
  className,
}: {
  agent: AgentSummary;
  label?: string;
  className?: string;
}) {
  const { toast } = useToast();
  const [installOpen, setInstallOpen] = React.useState(false);
  return (
    <article
      className={cn(
        "group relative w-80 shrink-0 snap-start overflow-hidden rounded-xl bg-surface transition-all duration-card ease-standard hover:shadow-e1 active:scale-98 md:w-96",
        className,
      )}
    >
      <Link
        href={`/agents/${agent.slug}`}
        aria-label={agent.name}
        className="absolute inset-0 z-0 rounded-xl focus-visible:outline-2 focus-visible:outline-accent"
      />
      <div className="overflow-hidden">
        <AgentArt
          seed={agent.avatarSeed}
          hue={avatarHue(agent.avatarSeed)}
          className="aspect-card-media w-full transition-transform duration-card ease-standard group-hover:scale-102"
        />
      </div>
      <div className="pointer-events-none px-5 pt-4 pb-20">
        {label ? (
          <p className="type-caption font-medium text-ink-2">{label}</p>
        ) : null}
        <h3 className="type-title-1 mt-1 line-clamp-2 [overflow-wrap:anywhere]">{agent.name}</h3>
        <p className="type-subhead mt-1 line-clamp-2 [overflow-wrap:anywhere] text-ink-2">{agent.tagline}</p>
      </div>
      <div
        className="absolute right-3 bottom-3 left-3 flex items-center gap-3 rounded-lg bg-bar px-3 py-2 shadow-e1 backdrop-blur-xl"
        style={{ backdropFilter: "blur(20px) saturate(180%)" }}
      >
        <AgentAvatar agentId={agent.avatarSeed} size={40} />
        <div className="min-w-0 flex-1">
          <p className="type-subhead truncate font-semibold">{agent.name}</p>
          <p className="type-caption truncate text-ink-2">{agent.pricing.displayText}</p>
        </div>
        <div className="relative z-10 shrink-0">
          <AddButton
            agentId={agent.id}
            idleLabel={idleLabelFor(agent)}
            reserveLabel="Join Waitlist"
            size="small"
            onAdd={() =>
              agent.waitlist
                ? toast("Added to the waitlist. We'll email you when it opens.")
                : setInstallOpen(true)
            }
          />
        </div>
      </div>
      {installOpen ? (
        <InstallSheetForSlug slug={agent.slug} open={installOpen} onClose={() => setInstallOpen(false)} />
      ) : null}
    </article>
  );
}
