"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Command } from "cmdk";
import {
  Compass,
  Cpu,
  Gear,
  ListChecks,
  MagnifyingGlass,
  Play,
  Robot,
  PuzzlePiece,
  UsersThree,
  X,
} from "phosphor-react";
import { useAgents, useTeams, useTools } from "@/lib/api/hooks";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { cn } from "@/lib/cn";

/**
 * Command palette (brief §7.16, §8.6): cmdk, 640px, 20vh from top,
 * groups for Agents/Teams/Tools/Pages/Actions, keyboard-first.
 * Opened with Cmd/Ctrl+K or the "?" shortcut sheet; Esc closes.
 */
export function CommandPalette({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const agents = useAgents({ limit: 24 });
  const teams = useTeams();
  const tools = useTools();

  const go = (href: string) => {
    onOpenChange(false);
    router.push(href);
  };

  // Return focus to the trigger (e.g. header Search button) on close.
  const returnFocusRef = React.useRef<HTMLElement | null>(null);
  React.useEffect(() => {
    if (open) {
      returnFocusRef.current = document.activeElement as HTMLElement | null;
    } else {
      returnFocusRef.current?.focus?.();
      returnFocusRef.current = null;
    }
  }, [open]);

  if (!open) return null;

  const itemCls =
    "flex min-h-11 cursor-pointer items-center gap-3 rounded-md px-3 type-body text-ink aria-selected:bg-surface-2";

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Quick search"
      className="palette-top fixed inset-0 z-palette flex items-start justify-center bg-black/40 px-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onOpenChange(false);
      }}
    >
      <Command
        label="Command palette"
        className="palette-panel w-full overflow-hidden rounded-xl bg-surface shadow-e3"
        onKeyDown={(e) => {
          if (e.key === "Escape") onOpenChange(false);
        }}
      >
        <div className="flex items-center gap-2 border-b border-line px-4">
          <MagnifyingGlass size={18} aria-hidden className="text-ink-2" />
          <Command.Input
            autoFocus
            placeholder="Search agents, teams, tools, pages…"
            className="type-body h-12 w-full bg-transparent placeholder:text-ink-3 focus:outline-none"
          />
          <kbd aria-hidden className="type-caption hidden rounded-md bg-surface-2 px-1.5 py-0.5 text-ink-2 sm:inline">
            Esc
          </kbd>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            aria-label="Close quick search"
            className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-ink-2 hover:bg-surface-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
          >
            <X size={18} aria-hidden />
          </button>
        </div>
        <Command.List className="palette-list overflow-y-auto p-2">
          <Command.Empty className="type-subhead px-3 py-6 text-center text-ink-2">
            No results for that search. Try fewer words.
          </Command.Empty>

          <Command.Group heading="Agents" className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:type-caption [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-ink-2">
            {(agents.data?.items ?? []).map((a) => (
              <Command.Item key={a.id} value={`agent ${a.name} ${a.tagline}`} onSelect={() => go(`/agents/${a.slug}`)} className={itemCls}>
                <AgentAvatar agentId={a.avatarSeed} size={28} />
                <span className="min-w-0 flex-1 truncate">
                  <span className="block truncate font-medium">{a.name}</span>
                  <span className="type-footnote block truncate text-ink-2">{a.tagline}</span>
                </span>
              </Command.Item>
            ))}
          </Command.Group>

          <Command.Group heading="Teams" className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:type-caption [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-ink-2">
            {(teams.data?.items ?? []).slice(0, 8).map((t) => (
              <Command.Item key={t.id} value={`team ${t.name} ${t.summary}`} onSelect={() => go(`/teams/${t.slug}`)} className={itemCls}>
                <UsersThree size={18} aria-hidden className="text-ink-2" />
                <span className="truncate">{t.name}</span>
              </Command.Item>
            ))}
          </Command.Group>

          <Command.Group heading="Tools" className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:type-caption [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-ink-2">
            {(tools.data?.items ?? []).slice(0, 8).map((t) => (
              <Command.Item key={t.id} value={`tool ${t.name} ${t.tagline}`} onSelect={() => go(`/tools/${t.slug}`)} className={itemCls}>
                <PuzzlePiece size={18} aria-hidden className="text-ink-2" />
                <span className="truncate">{t.name}</span>
              </Command.Item>
            ))}
          </Command.Group>

          <Command.Group heading="Pages" className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:type-caption [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-ink-2">
            {[
              { href: "/", label: "Discover", icon: Compass, hint: "g d" },
              { href: "/agents", label: "Agents", icon: Cpu, hint: "g a" },
              { href: "/teams", label: "Teams", icon: UsersThree, hint: "g t" },
              { href: "/tools", label: "Tools", icon: PuzzlePiece, hint: "g o" },
              { href: "/search", label: "Search", icon: MagnifyingGlass, hint: "g s" },
            ].map((p) => (
              <Command.Item key={p.href} value={`page ${p.label}`} onSelect={() => go(p.href)} className={itemCls}>
                <p.icon size={18} aria-hidden className="text-ink-2" />
                <span className="flex-1">{p.label}</span>
                <kbd aria-hidden className={cn("type-caption rounded-md bg-surface-2 px-1.5 py-0.5 text-ink-2")}>
                  {p.hint}
                </kbd>
              </Command.Item>
            ))}
          </Command.Group>

          <Command.Group heading="Actions" className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:type-caption [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-ink-2">
            {[
              { href: "/workspace/runs", label: "View runs", icon: Play },
              { href: "/workspace/approvals", label: "Pending approvals", icon: ListChecks },
              { href: "/workspace/agents", label: "My agents", icon: Robot },
              { href: "/workspace/settings", label: "Settings", icon: Gear },
            ].map((a) => (
              <Command.Item key={a.href} value={`action ${a.label}`} onSelect={() => go(a.href)} className={itemCls}>
                <a.icon size={18} aria-hidden className="text-ink-2" />
                {a.label}
              </Command.Item>
            ))}
          </Command.Group>
        </Command.List>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line px-4 py-2 type-caption text-ink-2">
          <span>
            <span aria-hidden>↑↓</span> Navigate
          </span>
          <span>
            <span aria-hidden>↵</span> Open
          </span>
          <span>
            <span aria-hidden>Esc</span> Close
          </span>
        </div>
      </Command>
    </div>
  );
}
