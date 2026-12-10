"use client";

import Link from "next/link";
import { Check, DotsThree } from "phosphor-react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import type { Tool } from "@/lib/api/contract";
import { Button } from "@/components/ui/Button";
import { cn } from "@/lib/cn";

const TYPE_LABELS: Record<Tool["type"], string> = {
  integration: "Integration",
  skill: "Skill",
  connector: "Data connector",
  browser: "Browser tool",
  runtime: "Code runtime",
  knowledge: "Knowledge pack",
};

export function toolTypeLabel(type: Tool["type"]): string {
  return TYPE_LABELS[type];
}

/**
 * ToolRow (brief §9.4): 48px neutral glyph tile, name, one-liner,
 * Connect button or Connected + check + Manage menu.
 */
export function ToolRow({
  tool,
  onConnect,
  onDisconnect,
}: {
  tool: Tool;
  onConnect: (tool: Tool) => void;
  onDisconnect?: (tool: Tool) => void;
}) {
  const connected = tool.connectionState === "connected";
  return (
    <div className="flex items-center gap-3 py-3">
      <span
        aria-hidden
        className="flex h-12 w-12 shrink-0 items-center justify-center rounded-md bg-surface-2 type-title-3"
      >
        {tool.name[0]}
      </span>
      <div className="min-w-0 flex-1">
        <p className="type-headline truncate">
          <Link href={`/tools/${tool.slug}`} className="focus-visible:outline-2 focus-visible:outline-accent">
            {tool.name}
          </Link>
        </p>
        <p className="type-subhead truncate text-ink-2">{tool.tagline}</p>
      </div>
      {connected ? (
        <span className="flex shrink-0 items-center gap-1">
          <span className="type-subhead inline-flex items-center gap-1.5 font-medium text-success">
            <Check size={16} weight="bold" aria-hidden /> Connected
          </span>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                aria-label={`Manage ${tool.name}`}
                className="flex h-11 w-11 items-center justify-center rounded-full text-ink-2 transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
              >
                <DotsThree size={18} aria-hidden />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content align="end" sideOffset={6} className="z-dropdown w-48 rounded-md bg-surface p-1.5 shadow-e2">
                <DropdownMenu.Item
                  className="flex min-h-11 items-center rounded-md px-3 type-subhead text-danger outline-none data-[highlighted]:bg-surface-2"
                  onSelect={() => onDisconnect?.(tool)}
                >
                  Disconnect
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </span>
      ) : (
        <Button variant="tonal" size="small" className="shrink-0" onClick={() => onConnect(tool)}>
          Connect
        </Button>
      )}
    </div>
  );
}

export function ToolGlyphTile({ tool, size = 48 }: { tool: Tool; size?: number }) {
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 items-center justify-center bg-surface-2 type-title-3")}
      style={{ width: size, height: size, borderRadius: Math.round(size * 0.2237) }}
    >
      {tool.name[0]}
    </span>
  );
}
