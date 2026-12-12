"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  Compass,
  Cpu,
  Robot,
  UsersThree,
  PuzzlePiece,
  MagnifyingGlass,
  Heart,
  Play,
  ListChecks,
  SquaresFour,
  WifiSlash,
} from "phosphor-react";
import { cn } from "@/lib/cn";
import { APP_NAME } from "@/lib/config";
import { SearchField } from "@/components/ui/FormFields";
import { AppLogo } from "@/components/ui/AppLogo";
import dynamic from "next/dynamic";

// Shell extras load on demand so Radix Dialog + hub code stay out of
// every route's initial JavaScript budget.
const CompareTray = dynamic(
  () => import("@/components/domain/CompareTray").then((m) => m.CompareTray),
  { ssr: false },
);
const CommandPaletteLazy = dynamic(
  () => import("./CommandPalette").then((m) => m.CommandPalette),
  { ssr: false },
);
import { Tooltip } from "@/components/ui/Feedback";

/** Lets PageHeader render a visible quick-search trigger inside the shell. */
const OpenPaletteContext = React.createContext<(() => void) | null>(null);

interface NavItem {
  href: string;
  key: "discover" | "agents" | "teams" | "tools" | "search";
  icon: React.ElementType;
}

const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", key: "discover", icon: Compass },
  { href: "/agents", key: "agents", icon: Cpu },
  { href: "/teams", key: "teams", icon: UsersThree },
  { href: "/tools", key: "tools", icon: PuzzlePiece },
  { href: "/search", key: "search", icon: MagnifyingGlass },
];

function isActive(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

/** Initials profile avatar (36px, brief §8.1). */
function ProfileAvatar({ size = 36 }: { size?: number }) {
  return (
    <span
      aria-hidden
      className="inline-flex shrink-0 items-center justify-center rounded-full bg-surface-3 type-footnote font-semibold text-ink"
      style={{ width: size, height: size }}
    >
      AK
    </span>
  );
}

function SidebarSearch() {
  const router = useRouter();
  const t = useTranslations("nav");
  const [value, setValue] = React.useState("");

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable;
      if (e.key === "/" && !typing) {
        e.preventDefault();
        document.getElementById("sidebar-search-input")?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        router.push(value ? `/search?q=${encodeURIComponent(value)}` : "/search");
      }}
    >
      <SearchField
        id="sidebar-search-input"
        label={t("search")}
        placeholder="Search agents, teams, tools…"
        value={value}
        onChange={setValue}
        onCancel={() => setValue("")}
      />
    </form>
  );
}

function Sidebar() {
  const pathname = usePathname();
  const t = useTranslations("nav");

  const workspaceItems = [
    { href: "/workspace/agents", label: t("myAgents"), icon: Robot },
    { href: "/workspace/runs", label: t("runs"), icon: Play },
    { href: "/workspace/approvals", label: t("approvals"), icon: ListChecks, count: 0 },
    { href: "/workspace/wishlist", label: t("wishlist"), icon: Heart },
  ] as const;

  return (
    <>
      {/* ≥1024: full 240px sidebar */}
      <aside className="fixed inset-y-0 left-0 z-nav hidden w-60 flex-col border-r border-line bg-bar backdrop-blur-xl lg:flex" style={{ backdropFilter: "blur(20px) saturate(180%)" }}>
        <Link href="/" className="flex min-h-11 items-center gap-2.5 px-4 pt-4 pb-2 focus-visible:outline-2 focus-visible:outline-accent" aria-label="AgentStore home">
          <AppLogo size={28} />
          <span className="type-headline">{APP_NAME}</span>
        </Link>
        <div className="px-4 pt-1">
          <SidebarSearch />
        </div>
        <nav aria-label="Primary" className="flex flex-col gap-1 px-3 pt-4">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = isActive(pathname, item.href);
            return (
              <Link
                key={item.key}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex min-h-11 items-center gap-3 rounded-md px-3 type-subhead transition-colors duration-fast focus-visible:outline-2 focus-visible:outline-accent",
                  active
                    ? "bg-accent-tint font-semibold text-accent-text"
                    : "text-ink-2 hover:bg-surface-2 hover:text-ink",
                )}
              >
                <Icon size={24} weight={active ? "fill" : "regular"} aria-hidden />
                {t(item.key)}
              </Link>
            );
          })}
        </nav>

        <div className="px-3 pt-6">
          <p className="px-3 pb-2 type-caption text-ink-2">{t("workspace")}</p>
          <nav aria-label={t("workspace")} className="flex flex-col gap-1">
            {workspaceItems.map((item) => {
              const Icon = item.icon;
              const count = "count" in item ? item.count : undefined;
              const active = isActive(pathname, item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex min-h-11 items-center gap-3 rounded-md px-3 type-subhead transition-colors duration-fast focus-visible:outline-2 focus-visible:outline-accent",
                    active
                      ? "bg-accent-tint font-semibold text-accent-text"
                      : "text-ink-2 hover:bg-surface-2 hover:text-ink",
                  )}
                >
                  <Icon size={24} weight={active ? "fill" : "regular"} aria-hidden />
                  <span className="flex-1">{item.label}</span>
                  {count ? (
                    <span className="rounded-pill bg-accent px-1.5 type-caption text-white tabular-nums">
                      {count}
                    </span>
                  ) : null}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="mt-auto p-3">
          <Link
            href="/workspace"
            aria-current={isActive(pathname, "/workspace") ? "page" : undefined}
            className="flex min-h-11 items-center gap-3 rounded-md px-3 py-2 transition-colors duration-fast hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
          >
            <ProfileAvatar size={36} />
            <span className="flex min-w-0 flex-col">
              <span className="type-subhead font-medium truncate">Asha Kapoor</span>
              <span className="type-caption text-ink-2">Free plan</span>
            </span>
          </Link>
        </div>
      </aside>

      {/* 768–1023: 64px icon rail */}
      <aside className="fixed inset-y-0 left-0 z-nav hidden w-16 flex-col items-center border-r border-line bg-bar py-4 backdrop-blur-xl md:flex lg:hidden" style={{ backdropFilter: "blur(20px) saturate(180%)" }}>
        <Link href="/" aria-label="AgentStore home" className="mb-3 inline-flex min-h-11 min-w-11 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-accent">
          <AppLogo size={32} />
        </Link>
        <nav aria-label="Primary" className="flex flex-col items-center gap-2">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = isActive(pathname, item.href);
            return (
              <Tooltip key={item.key} label={t(item.key)}>
                <Link
                  href={item.href}
                  aria-label={t(item.key)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex h-11 w-11 items-center justify-center rounded-md transition-colors duration-fast focus-visible:outline-2 focus-visible:outline-accent",
                    active ? "bg-accent-tint text-accent-text" : "text-ink-2 hover:bg-surface-2 hover:text-ink",
                  )}
                >
                  <Icon size={24} weight={active ? "fill" : "regular"} aria-hidden />
                </Link>
              </Tooltip>
            );
          })}
        </nav>
        <div className="mt-auto">
          <Tooltip label={t("workspace")}>
            <Link
              href="/workspace"
              aria-label={t("workspace")}
              aria-current={isActive(pathname, "/workspace") ? "page" : undefined}
              className={cn(
                "inline-flex min-h-11 min-w-11 items-center justify-center rounded-full focus-visible:outline-2 focus-visible:outline-accent",
                isActive(pathname, "/workspace") && "bg-accent-tint",
              )}
            >
              <ProfileAvatar size={36} />
            </Link>
          </Tooltip>
        </div>
      </aside>
    </>
  );
}

function TabBar() {
  const pathname = usePathname();
  const t = useTranslations("nav");
  return (
    <nav
      aria-label="Primary"
      className="fixed inset-x-0 bottom-0 z-nav border-t border-line bg-bar pb-safe backdrop-blur-xl md:hidden"
      style={{ backdropFilter: "blur(20px) saturate(180%)" }}
    >
      <div className="tabbar-h flex">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = isActive(pathname, item.href);
          return (
            <Link
              key={item.key}
              href={item.href}
              aria-current={active ? "page" : undefined}
              onClick={() => {
                if (active) {
                  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
                  window.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" });
                }
              }}
              className={cn(
                "relative flex min-h-11 flex-1 flex-col items-center justify-center gap-0.5 focus-visible:outline-2 focus-visible:outline-accent",
                active ? "text-accent-text" : "text-ink-2",
              )}
            >
              {active ? (
                <span aria-hidden className="absolute top-0 h-0.5 w-10 rounded-pill bg-accent" />
              ) : null}
              <Icon size={24} weight={active ? "fill" : "regular"} aria-hidden />
              <span className={cn("type-caption", active ? "font-semibold" : "font-medium")}>
                {t(item.key)}
              </span>
            </Link>
          );
        })}
        {(() => {
          const active = isActive(pathname, "/workspace");
          return (
            <Link
              href="/workspace"
              aria-current={active ? "page" : undefined}
              className={cn(
                "relative flex min-h-11 flex-1 flex-col items-center justify-center gap-0.5 focus-visible:outline-2 focus-visible:outline-accent",
                active ? "text-accent-text" : "text-ink-2",
              )}
            >
              {active ? (
                <span aria-hidden className="absolute top-0 h-0.5 w-10 rounded-pill bg-accent" />
              ) : null}
              <SquaresFour size={24} weight={active ? "fill" : "regular"} aria-hidden />
              <span className={cn("type-caption", active ? "font-semibold" : "font-medium")}>
                {t("workspace")}
              </span>
            </Link>
          );
        })()}
      </div>
    </nav>
  );
}

/**
 * Collapsing page header (brief §8.1): Large Title + optional context line;
 * past ~36px of scroll the title collapses into the translucent bar.
 * Desktop keeps the same pattern inside the sticky content top bar (§8.2).
 */
export function PageHeader({
  title,
  contextLine,
  trailing,
  hideExpandedTitle,
}: {
  title: string;
  contextLine?: string;
  trailing?: React.ReactNode;
  /** Agent detail: the band carries the name; header shows it only collapsed (§8.5). */
  hideExpandedTitle?: boolean;
}) {
  const [collapsed, setCollapsed] = React.useState(false);
  const openPalette = React.useContext(OpenPaletteContext);
  const pathname = usePathname();
  const workspaceActive = isActive(pathname, "/workspace");

  React.useEffect(() => {
    const onScroll = () => setCollapsed(window.scrollY > 36);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const expandedHidden = hideExpandedTitle && !collapsed;

  return (
    <header className="sticky top-0 z-sticky -mx-4 px-4 md:-mx-6 md:px-6 lg:-mx-10 lg:px-10">
      <div
        className={cn(
          "flex items-center justify-between gap-3 transition-colors duration-base",
          collapsed
            ? "border-b border-line bg-bar py-2 backdrop-blur-xl"
            : "border-b border-transparent bg-transparent pt-3 pb-2",
        )}
        style={collapsed ? { backdropFilter: "blur(20px) saturate(180%)" } : undefined}
      >
        <div className="min-w-0 flex-1">
          {contextLine && !collapsed ? (
            <p className="type-footnote text-ink-2">{contextLine}</p>
          ) : null}
          <h1
            aria-hidden={expandedHidden ? true : undefined}
            className={cn(
              "transition-[font-size,line-height] duration-base ease-standard motion-reduce:transition-none",
              collapsed
                ? "type-headline truncate text-left"
                : expandedHidden
                  ? "sr-only"
                  : "type-large-title text-left",
            )}
          >
            {title}
          </h1>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {trailing ?? (
            <>
              {openPalette ? (
                <button
                  type="button"
                  onClick={openPalette}
                  aria-label="Quick search agents, teams, tools, and pages"
                  className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-full px-2 text-ink-2 transition-colors duration-fast hover:bg-surface-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-accent sm:px-3"
                >
                  <MagnifyingGlass size={20} aria-hidden />
                  <span className="type-subhead">Search</span>
                  <kbd
                    aria-hidden
                    className="type-caption hidden rounded-md bg-surface-2 px-1.5 py-0.5 text-ink-2 lg:inline"
                  >
                    Ctrl K
                  </kbd>
                </button>
              ) : null}
              <Link
                href="/workspace"
                aria-label="Your workspace"
                aria-current={workspaceActive ? "page" : undefined}
                className={cn(
                  "inline-flex min-h-11 items-center justify-center gap-2 rounded-full px-2 text-ink transition-colors duration-fast focus-visible:outline-2 focus-visible:outline-accent sm:px-3",
                  workspaceActive ? "bg-accent-tint" : "hover:bg-surface-2",
                )}
              >
                <ProfileAvatar size={36} />
                <span className="type-subhead font-medium">Workspace</span>
              </Link>
            </>
          )}
        </div>
      </div>
    </header>
  );
}

/** App-wide footer: existing routes only, every target at least 44px. */
function SiteFooter() {
  const pathname = usePathname();
  const t = useTranslations("nav");
  const items: Array<{ href: string; label: string }> = [
    ...NAV_ITEMS.map((item) => ({ href: item.href, label: t(item.key) })),
    { href: "/workspace", label: t("workspace") },
    { href: "/sign-in", label: t("signIn") },
  ];
  return (
    <footer className="mt-14 border-t border-line pt-4 pb-2">
      <nav aria-label="Footer" className="flex flex-wrap items-center gap-x-1">
        {items.map((item) => {
          const active = isActive(pathname, item.href);
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "inline-flex min-h-11 items-center px-2 type-subhead transition-colors duration-fast focus-visible:outline-2 focus-visible:outline-accent",
                active ? "font-semibold text-accent-text" : "text-ink-2 hover:text-ink",
              )}
            >
              {item.label}
            </Link>
          );
        })}
      </nav>
      <p className="type-footnote mt-1 max-w-prose text-ink-2">
        Check each agent’s permissions, pricing, and data practices before you add it.
      </p>
    </footer>
  );
}

/**
 * Offline experience (brief §9.20): persistent banner with Retry;
 * cached content stays readable, network actions explain themselves.
 */
function OfflineBanner() {
  const [offline, setOffline] = React.useState(false);
  React.useEffect(() => {
    const update = () => setOffline(!navigator.onLine);
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  if (!offline) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 top-16 z-toast flex justify-center px-4" role="status">
      <div className="pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-pill bg-ink py-1 pr-1 pl-4 text-bg shadow-e3">
        <WifiSlash size={16} aria-hidden className="shrink-0" />
        <span className="type-subhead">You’re offline — reading still works.</span>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="type-subhead inline-flex min-h-11 items-center rounded-pill px-3 font-semibold underline focus-visible:outline-2 focus-visible:outline-white"
        >
          Retry
        </button>
      </div>
    </div>
  );
}

/** App shell: sidebar (md+) / tab bar (mobile) around page content (§8.1–8.2). */
export function AppShell({ children }: { children: React.ReactNode }) {
  const [paletteOpen, setPaletteOpen] = React.useState(false);
  const openPalette = React.useCallback(() => setPaletteOpen(true), []);
  const router = useRouter();

  React.useEffect(() => {
    let gPending = false;
    let gTimer: ReturnType<typeof setTimeout> | undefined;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        target?.isContentEditable;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (typing) return;
      if (e.key === "?") {
        setPaletteOpen(true);
        return;
      }
      if (e.key === "g" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        gPending = true;
        clearTimeout(gTimer);
        gTimer = setTimeout(() => { gPending = false; }, 900);
        return;
      }
      if (gPending) {
        const routes: Record<string, string> = {
          d: "/",
          a: "/agents",
          t: "/teams",
          o: "/tools",
          s: "/search",
        };
        const href = routes[e.key];
        gPending = false;
        clearTimeout(gTimer);
        if (href) {
          e.preventDefault();
          router.push(href);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      clearTimeout(gTimer);
    };
  }, [router]);

  return (
    <div className="min-h-dvh bg-bg text-ink">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-toast focus:inline-flex focus:min-h-11 focus:items-center focus:rounded-md focus:bg-surface focus:px-3 focus:shadow-e2 focus-visible:outline-2 focus-visible:outline-accent"
      >
        Skip to content
      </a>
      <Sidebar />
      <div className="md:pl-16 lg:pl-60">
        <div className="content-max mx-auto w-full px-4 pb-24 md:px-6 md:pb-16 lg:px-10">
          <OpenPaletteContext.Provider value={openPalette}>
            {children}
            <SiteFooter />
          </OpenPaletteContext.Provider>
        </div>
      </div>
      <TabBar />
      <CompareTray />
      <OfflineBanner />
      <CommandPaletteLazy open={paletteOpen} onOpenChange={setPaletteOpen} />
    </div>
  );
}
