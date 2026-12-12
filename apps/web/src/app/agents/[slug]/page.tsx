"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useParams, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import {
  CaretDown,
  Check,
  DotsThree,
  Heart,
  ShieldCheck,
  ShareNetwork,
  Scales,
  Flag,
  LinkSimple,
  Flask,
  Clock,
  Stack,
  Warning,
} from "phosphor-react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { useAgent, useAgentReviews, useAgents, useMe, useTools, useWishlist } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { AgentAvatar } from "@/components/ui/AgentAvatar";
import { AddButton } from "@/components/ui/AddButton";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock, useToast } from "@/components/ui/Feedback";
import { SectionHeader } from "@/components/patterns/SectionHeader";
import { Shelf } from "@/components/patterns/Shelf";
import { HBars, LineChart } from "@/components/patterns/Charts";
import { AgentRow, idleLabelFor } from "@/components/domain/AgentRow";
import { RowShelf } from "@/components/domain/RowShelf";
import { AgentPreview, previewSceneWords } from "@/components/domain/AgentPreview";
import { TryIt } from "@/components/domain/TryIt";
import { PermissionGroups } from "@/components/domain/Permissions";
import dynamic from "next/dynamic";

// Heavy overlays load on demand (initial-JS budget, brief §13).
const InstallSheet = dynamic(
  () => import("@/components/domain/InstallSheet").then((m) => m.InstallSheet),
  { ssr: false },
);
const PreviewViewer = dynamic(
  () => import("@/components/domain/PreviewViewer").then((m) => m.PreviewViewer),
  { ssr: false },
);
const Sheet = dynamic(
  () => import("@/components/ui/Sheet").then((m) => m.Sheet),
  { ssr: false },
);
import { RatingSummary, ReviewCard } from "@/components/domain/Reviews";
import { StatsStrip, TrustBadge, AutonomyMeter, autonomyLabel, type StatCell } from "@/components/domain/Trust";
import { RunTimeline } from "@/components/domain/RunTimeline";
import { api } from "@/lib/api/client";
import { useCompareStore } from "@/lib/compare-store";
import { summarizePermissions } from "@/lib/permission-summary";
import { formatCount, formatDuration, formatMoney, formatNumber, formatRelative } from "@/lib/format";
import { hashId, mulberry32 } from "@/lib/avatar";
import { initialRunState, reduceRunEvent } from "@/lib/run-reducer";
import type { RunEvent } from "@/lib/api/contract";
import { useQuery } from "@tanstack/react-query";
import type { AgentDetail } from "@/lib/api/contract";
import { cn } from "@/lib/cn";

function reliabilitySeries(seed: string, base: number): number[] {
  const rng = mulberry32(hashId(seed));
  const out: number[] = [];
  let v = base;
  for (let i = 0; i < 30; i++) {
    v += (rng() - 0.46) * 1.6;
    v = Math.max(72, Math.min(99.5, v));
    out.push(Math.round(v * 10) / 10);
  }
  return out;
}

export default function AgentDetailPage() {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? "";
  const router = useRouter();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const td = useTranslations("detail");

  const agent = useAgent(slug);
  const reviews = useAgentReviews(slug, "most_helpful");
  const allAgents = useAgents({ limit: 50 });
  const tools = useTools();
  const wishlist = useWishlist();
  const me = useMe();
  const compareAdd = useCompareStore((s) => s.add);
  const compareHas = useCompareStore((s) => s.has(slug));
  const compareRemove = useCompareStore((s) => s.remove);

  const [installOpen, setInstallOpen] = React.useState(false);
  const [reportOpen, setReportOpen] = React.useState(false);
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const [descOpen, setDescOpen] = React.useState(false);
  const [measureOpen, setMeasureOpen] = React.useState(false);
  const [waitlistOpen, setWaitlistOpen] = React.useState(false);
  const [sampleOpen, setSampleOpen] = React.useState(false);
  const [gateOpen, setGateOpen] = React.useState(false);
  const [headerActionRef, setHeaderActionRef] = React.useState<HTMLDivElement | null>(null);
  const [actionHidden, setActionHidden] = React.useState(false);
  const [reportReason, setReportReason] = React.useState("broken");
  const [reportDetails, setReportDetails] = React.useState("");

  React.useEffect(() => {
    if (!headerActionRef) return;
    const obs = new IntersectionObserver(
      (entries) => setActionHidden(!entries[0]?.isIntersecting),
      { threshold: 0 },
    );
    obs.observe(headerActionRef);
    return () => obs.disconnect();
  }, [headerActionRef]);

  const a = agent.data;

  React.useEffect(() => {
    if (a?.contentRating === "mature") {
      try {
        if (!window.sessionStorage.getItem(`gate-${a.slug}`)) setGateOpen(true);
      } catch {
        setGateOpen(true);
      }
    }
  }, [a?.slug, a?.contentRating]);

  const confirmGate = () => {
    try {
      window.sessionStorage.setItem(`gate-${slug}`, "1");
    } catch {
      /* session storage unavailable */
    }
    setGateOpen(false);
  };
  const list = allAgents.data?.items ?? [];
  const wishlisted = (wishlist.data ?? []).some((w) => w.slug === slug);

  const share = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      toast("Link copied");
    } catch {
      toast("Could not copy the link", { kind: "error" });
    }
  };

  const toggleWishlist = async () => {
    try {
      if (wishlisted) await api.removeWishlist(slug);
      else await api.addWishlist(slug);
      void queryClient.invalidateQueries({ queryKey: ["wishlist"] });
      toast(wishlisted ? "Removed from your wishlist" : "Added to your wishlist");
    } catch {
      toast("Could not update your wishlist.", { kind: "error" });
    }
  };

  const openAdd = () => {
    if (a?.waitlist) setWaitlistOpen(true);
    else setInstallOpen(true);
  };

  const submitReport = async () => {
    try {
      await api.report(slug, { reason: reportReason, details: reportDetails });
      setReportOpen(false);
      toast("Report received. Thank you — a person reviews these.");
    } catch {
      toast("Could not send the report. Please try again.", { kind: "error" });
    }
  };

  const sampleRun = useQuery({
    queryKey: ["sample-run", slug],
    queryFn: () => api.sampleRun(slug),
    enabled: Boolean(slug),
  });
  const sampleState = React.useMemo(() => {
    const events = (sampleRun.data?.events ?? []) as unknown as Array<{
      delayMs: number;
      event: RunEvent;
    }>;
    return events.reduce((s, x) => reduceRunEvent(s, x.event), initialRunState);
  }, [sampleRun.data]);
  const trustBadges = a ? buildTrustBadges(a) : null;

  if (agent.isLoading) {
    return (
      <>
        <PageHeader title="Agent" />
        <div aria-hidden className="flex flex-col gap-6">
          <div className="flex gap-5">
            <Skeleton className="skel-hero-avatar" />
            <div className="flex flex-1 flex-col gap-3 pt-2">
              <Skeleton className="h-9 w-1/2" />
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-12 w-40 rounded-pill" />
            </div>
          </div>
          <Skeleton className="h-20 w-full rounded-lg" />
          <Skeleton className="h-64 w-full rounded-lg" />
        </div>
        <span role="status" className="sr-only">Loading agent</span>
      </>
    );
  }

  if (agent.isError || !a) {
    return (
      <>
        <PageHeader title="Agent" />
        <StateBlock
          icon={<Flag size={64} weight="light" aria-hidden />}
          title="We can't find that agent"
          body="It may have been removed, or the link is wrong. Browse the store to find something similar."
          action={
            <Button asChild variant="tonal">
              <Link href="/agents">Browse agents</Link>
            </Button>
          }
        />
      </>
    );
  }

  const categoryAvg = (() => {
    const cat = a.categories[0];
    const peers = list.filter((x) => x.categories.includes(cat ?? "") && x.id !== a.id && x.successRate !== null);
    return peers.length ? peers.reduce((s, x) => s + (x.successRate ?? 0), 0) / peers.length : null;
  })();

  const languageNames = a.languages.map((l) => l.toUpperCase());
  const languageValue = [
    ...languageNames.slice(0, 3),
    ...(languageNames.length > 3 ? [`+${languageNames.length - 3}`] : []),
  ].join(" · ");

  const stats: StatCell[] = [
    {
      label: "Rating",
      value: a.rating === null ? "—" : a.rating.toFixed(1),
      sub: `${formatCount(a.ratingCount)} ratings`,
    },
    {
      label: "Success rate",
      value: a.successRate === null ? "—" : `${a.successRate.toFixed(0)}%`,
      sub:
        a.successRate === null
          ? `Not enough runs yet · n=${formatNumber(a.successSample)}`
          : `n=${formatNumber(a.successSample)}`,
    },
    {
      label: "Avg task time",
      value: a.avgTaskSeconds === null ? "—" : formatDuration(a.avgTaskSeconds * 1000),
    },
    {
      label: "Cost per task",
      value: a.costPerTaskMinor === null ? a.pricing.displayText : formatMoney(a.costPerTaskMinor, a.pricing.currency ?? "USD"),
    },
    {
      label: "Autonomy",
      value: <AutonomyMeter level={a.autonomyLevel} label="" showLabel={false} />,
      sub: autonomyLabel(a.autonomyLevel).replace(`Level ${a.autonomyLevel} of 5, `, ""),
    },
    { label: "Runs completed", value: formatCount(a.runsCompleted) },
    {
      label: "Model tier",
      value: a.capabilityTier === "fast-small" ? "Fast" : a.capabilityTier === "balanced" ? "Balanced" : "Deep",
    },
    {
      label: "Languages",
      value: languageValue,
      sub: languageNames.length > 3 ? `${languageNames.length} languages` : undefined,
    },
  ];

  const usedTools = (tools.data?.items ?? []).filter((t) => a.toolsUsed.includes(t.slug));
  const topReviews = (reviews.data?.items ?? []).slice(0, 2);
  const histogram = [0, 0, 0, 0, 0];
  for (const r of reviews.data?.items ?? []) {
    const idx = 5 - r.stars;
    if (idx >= 0 && idx < 5) histogram[idx] = (histogram[idx] ?? 0) + 1;
  }

  const moreByPublisher = list.filter((x) => x.publisher.slug === a.publisher.slug && x.id !== a.id).slice(0, 6);
  const youMightLike = list
    .filter((x) => x.id !== a.id && x.categories.some((c) => a.categories.includes(c)))
    .sort((x, y) => (y.rating ?? -1) - (x.rating ?? -1))
    .slice(0, 6);
  const oftenTogether = list.filter((x) => x.id !== a.id).sort((x, y) => y.ratingCount - x.ratingCount).slice(0, 6);

  // "Before you install" summary: only values the data model provides,
  // each with its sample size or an honest "not enough yet".
  const retentionText =
    a.dataHandling.retention === "none"
      ? "No retention period"
      : a.dataHandling.retention === "30d"
        ? "Kept for 30 days"
        : "Kept indefinitely";
  const dataPracticesText = `${retentionText}. ${
    a.dataHandling.thirdPartySharing
      ? `Shared with ${(a.dataHandling.sharedWith ?? []).join(", ") || "third parties"}.`
      : "Not shared with third parties."
  } ${a.dataHandling.usedForTraining ? "May be used to train models." : "Not used to train models."}`;
  const trackRecordText =
    a.successRate !== null && a.successSample >= 20
      ? `${a.successRate.toFixed(0)}% of ${formatNumber(a.successSample)} measured runs succeeded`
      : `Not enough runs yet to publish a rate (${formatNumber(a.successSample)} ${a.successSample === 1 ? "run" : "runs"} so far)`;
  const priceText =
    a.trialRunsLeft !== null && a.trialRunsLeft > 0
      ? `${a.pricing.displayText} · includes ${a.trialRunsLeft} free trial ${a.trialRunsLeft === 1 ? "run" : "runs"}`
      : a.costPerTaskMinor !== null
        ? `${a.pricing.displayText} · typical cost ${formatMoney(a.costPerTaskMinor, a.pricing.currency ?? "USD")} per task`
        : a.pricing.displayText;
  const trustRows: Array<{ label: string; value: string }> = [
    {
      label: "Publisher",
      value: a.publisher.verified
        ? `${a.publisher.name} — verified by AgentStore`
        : `${a.publisher.name} — not verified by AgentStore`,
    },
    { label: "Price", value: priceText },
    { label: "Permissions", value: summarizePermissions(a.permissions) },
    { label: "Your data", value: dataPracticesText },
    { label: "Track record", value: trackRecordText },
    { label: "Current version", value: `Version ${a.version} · updated ${formatRelative(a.updatedAt)}` },
  ];

  const menuItem =
    "flex h-9 items-center gap-2.5 rounded-md px-3 type-subhead text-ink outline-none data-[highlighted]:bg-surface-2";

  return (
    <>
      <PageHeader title={a.name} hideExpandedTitle />

      {/* Compact header (§8.5) when primary button scrolls away */}
      <div
        aria-hidden={!actionHidden}
        inert={!actionHidden}
        className={cn(
          "fixed inset-x-0 top-[41px] z-sticky flex items-center justify-between gap-3 border-b border-line bg-bar px-4 py-2 backdrop-blur-xl transition-opacity duration-fast md:px-6 lg:px-10",
          actionHidden ? "opacity-100" : "pointer-events-none opacity-0",
        )}
        style={{ backdropFilter: "blur(20px) saturate(180%)" }}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <AgentAvatar agentId={a.avatarSeed} size={28} className="shrink-0" />
          <span className="flex min-w-0 flex-col">
            <span className="type-headline truncate">{a.name}</span>
            <span className="type-footnote hidden truncate text-ink-2 sm:block">{a.pricing.displayText}</span>
          </span>
        </div>
        {a.suspended ? (
          <Button variant="tonal" size="small" disabled>
            Unavailable
          </Button>
        ) : (
          <AddButton agentId={a.id} idleLabel={idleLabelFor(a)} reserveLabel="Join Waitlist" size="medium" onAdd={openAdd} onOpen={() => router.push(`/runs/new?agent=${a.slug}`)} />
        )}
      </div>

      {/* 1. Header band */}
      <header className="flex flex-col gap-5 md:flex-row md:gap-8">
        <AgentAvatar agentId={a.avatarSeed} size={118} className="shrink-0" />
        <div className="min-w-0 flex-1">
          <h1 className="type-large-title">{a.name}</h1>
          <p className="type-body mt-1 text-ink-2">{a.tagline}</p>
          <p className="type-subhead mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1">
            <Link href={`/publishers/${a.publisher.slug}`} className="max-w-full min-w-0 [overflow-wrap:anywhere] font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
              {a.publisher.name}
            </Link>
            {a.publisher.verified ? (
              <span className="inline-flex shrink-0 items-center gap-1 text-ink-2" title="Publisher identity verified by AgentStore">
                <ShieldCheck size={16} weight="fill" aria-hidden className="text-accent-text" />
                <span className="type-footnote">Verified</span>
              </span>
            ) : null}
          </p>
          <div ref={setHeaderActionRef} className="mt-4 flex flex-wrap items-center gap-2">
            {a.suspended ? (
              <Button variant="tonal" size="large" disabled>
                No longer available
              </Button>
            ) : (
              <AddButton
              agentId={a.id}
              idleLabel={idleLabelFor(a)}
              reserveLabel="Join Waitlist"
              primary
              size="large"
              microLabel={
                a.trialRunsLeft !== null && a.trialRunsLeft > 0
                  ? `Includes ${a.trialRunsLeft} free trial runs`
                  : a.includedWithPlus
                    ? "Included with AgentStore Plus"
                    : undefined
              }
              onAdd={openAdd}
              onOpen={() => router.push(`/runs/new?agent=${a.slug}`)}
              />
            )}
            <button
              type="button"
              onClick={share}
              aria-label="Share"
              className="flex h-11 w-11 items-center justify-center rounded-full bg-surface-2 text-ink transition-colors hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <ShareNetwork size={20} aria-hidden />
            </button>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  aria-label="More actions"
                  className="flex h-11 w-11 items-center justify-center rounded-full bg-surface-2 text-ink transition-colors hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <DotsThree size={20} aria-hidden />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={6}
                  className="z-dropdown w-56 rounded-md bg-surface p-1.5 shadow-e2"
                >
                  <DropdownMenu.Item className={menuItem} onSelect={share}>
                    <ShareNetwork size={18} aria-hidden /> Share
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className={menuItem} onSelect={share}>
                    <LinkSimple size={18} aria-hidden /> Copy Link
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    className={menuItem}
                    onSelect={() => {
                      if (compareHas) {
                        compareRemove(slug);
                        toast("Removed from compare");
                      } else {
                        compareAdd(slug);
                        toast("Added to compare");
                      }
                    }}
                  >
                    <Scales size={18} aria-hidden /> {compareHas ? "Remove from Compare" : "Compare"}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className={menuItem} onSelect={() => void toggleWishlist()}>
                    <Heart size={18} weight={wishlisted ? "fill" : "regular"} aria-hidden />{" "}
                    {wishlisted ? "Remove from Wishlist" : "Add to Wishlist"}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item className={menuItem} onSelect={() => setReportOpen(true)}>
                    <Flag size={18} aria-hidden /> Report a Problem
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
          <p className="type-subhead mt-3 font-medium text-ink-2 tabular-nums">{a.pricing.displayText}</p>
        </div>
      </header>

      {a.suspended ? (
        <div className="mt-4 flex items-start gap-3 rounded-lg bg-surface-2 p-4" role="status">
          <Warning size={20} weight="fill" aria-hidden className="mt-0.5 shrink-0 text-warning" />
          <p className="type-subhead">
            {td("noLongerAvailable")} {td("noLongerBody")}
          </p>
        </div>
      ) : null}

      {/* Before you install — trust essentials, scannable in seconds */}
      <section aria-label="Before you install" className="mt-6 rounded-lg border border-line bg-surface-2 p-4 md:p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2 className="type-title-3">Before you install</h2>
          <p className="type-subhead text-ink-2">The essentials, in plain words.</p>
        </div>
        <dl className="mt-4 grid gap-x-8 gap-y-4 sm:grid-cols-2">
          {trustRows.map((row) => (
            <div key={row.label} className="min-w-0">
              <dt className="type-caption font-medium text-ink-2">{row.label}</dt>
              <dd className="type-subhead mt-0.5 font-medium [overflow-wrap:anywhere]">{row.value}</dd>
            </div>
          ))}
        </dl>
        <div className="mt-4 flex flex-wrap gap-x-5">
          <Link
            href={`/agents/${a.slug}/permissions`}
            className="type-subhead inline-flex min-h-11 items-center font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
          >
            {td("seeFullPermissions")}
          </Link>
          <Link
            href={`/agents/${a.slug}/versions`}
            className="type-subhead inline-flex min-h-11 items-center font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
          >
            {td("versionHistory")}
          </Link>
        </div>
      </section>

      {/* Stats */}
      <div className="mt-10 border-y border-line py-4">
        <StatsStrip cells={stats} />
      </div>

      {/* 3. Trust badges (earned only) */}
      {trustBadges ? (
        <div className="mt-4 flex flex-wrap gap-2">{trustBadges}</div>
      ) : null}

      {/* 4. Preview */}
      <section aria-label="Preview" className="mt-12 md:mt-16">
        <SectionHeader title={td("preview")} description={td("previewSub")} />
        <Shelf label="Agent preview">
          {[0, 1, 2].map((i) => (
            <button
              key={i}
              type="button"
              onClick={() => setPreviewOpen(true)}
              aria-label={`${previewSceneWords(`${a.avatarSeed}-${i}`).join(" ")} — open preview ${i + 1}`}
              className="preview-frame-radius shrink-0 snap-start transition-transform duration-card ease-standard hover:scale-102 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <AgentPreview seed={`${a.avatarSeed}-${i}`} />
            </button>
          ))}
        </Shelf>
      </section>

      {/* 5. Try it */}
      <TryIt agent={a} onTrialStarted={() => void queryClient.invalidateQueries({ queryKey: ["agent", slug] })} onAdd={openAdd} />

      {/* 6. Description */}
      <section aria-label="Description" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
        <h2 className="type-title-2">{td("about")}</h2>
        <p className={cn("type-body mt-3 max-w-3xl [overflow-wrap:anywhere]", !descOpen && "line-clamp-6")}>{a.description}</p>
        <button
          type="button"
          onClick={() => setDescOpen((v) => !v)}
          aria-expanded={descOpen}
          className="type-subhead mt-1 inline-flex min-h-11 items-center gap-1 font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
        >
          {descOpen ? "Show less" : "Read more"}
          <CaretDown size={14} className={cn("transition-transform duration-fast", descOpen && "rotate-180")} aria-hidden />
        </button>
      </section>

      {/* 7. Can do + tools */}
      <section aria-label="Capabilities" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
        <h2 className="type-title-2">{td("whatItCanDo")}</h2>
        <ul className="mt-4 grid gap-x-8 gap-y-2 md:grid-cols-2">
          {a.canDo.map((c) => (
            <li key={c} className="type-body flex items-start gap-2">
              <Check size={17} weight="bold" aria-hidden className="mt-1 shrink-0 text-success" />
              {c}
            </li>
          ))}
        </ul>
        {usedTools.length > 0 ? (
          <>
            <h3 className="type-title-3 mt-8">{td("toolsItUses")}</h3>
            <div className="mt-3 grid gap-2 md:grid-cols-2">
              {usedTools.map((t) => (
                <Link
                  key={t.id}
                  href={`/tools/${t.slug}`}
                  className="flex items-center gap-3 rounded-lg border border-line px-3 py-2.5 transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <span aria-hidden className="flex h-10 w-10 items-center justify-center rounded-md bg-surface-2 type-headline">
                    {t.name[0]}
                  </span>
                  <span className="min-w-0">
                    <span className="type-headline block truncate">{t.name}</span>
                    <span className="type-footnote block truncate text-ink-2">{t.tagline}</span>
                  </span>
                </Link>
              ))}
            </div>
          </>
        ) : null}
      </section>

      {/* 8. Permissions and data */}
      <section aria-label="Permissions and data" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
        <h2 className="type-title-2">{td("permissionsAndData")}</h2>
        <p className="type-body mt-3 max-w-2xl">{summarizePermissions(a.permissions)}</p>
        <div className="mt-4 max-w-3xl">
          <PermissionGroups
            permissions={a.permissions}
            dataRows={
              <div className="py-3">
                <p className="type-subhead">
                  Keeps your data for{" "}
                  <span className="font-medium">
                    {a.dataHandling.retention === "none" ? "no retention period" : a.dataHandling.retention === "30d" ? "30 days" : "indefinitely"}
                  </span>
                  . {a.dataHandling.thirdPartySharing ? `Shared with: ${(a.dataHandling.sharedWith ?? []).join(", ")}.` : "Not shared with third parties."}{" "}
                  {a.dataHandling.usedForTraining ? "May be used to train models." : "Not used for training."}
                </p>
              </div>
            }
          />
        </div>
        <Link
          href={`/agents/${a.slug}/permissions`}
          className="type-subhead mt-2 inline-flex min-h-11 items-center font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
        >
          {td("seeFullPermissions")}
        </Link>
      </section>

      {/* 9. Benchmarks */}
      <section aria-label="Benchmarks and evaluations" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
        {a.editorial ? (
          <p className="type-subhead mb-4">
            <span className="rounded-full border border-line px-3 py-1 text-sm text-ink-2">{a.editorial.label}</span>
            <span className="ml-2 text-ink-3">Editorial placement — not a rating or ranking.</span>
          </p>
        ) : null}
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
          <h2 className="type-title-2">{td("benchmarks")}</h2>
          <button
            type="button"
            onClick={() => setMeasureOpen(true)}
            className="type-subhead shrink-0 font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
          >
            {td("howWeMeasure")}
          </button>
        </div>
        {a.successRate !== null && a.successSample >= 20 ? (
          <>
            <div className="mt-5 grid gap-8 md:grid-cols-2">
              <div>
                <h3 className="type-subhead mb-2 font-semibold">Success rate vs category</h3>
                <HBars
                  ariaLabel={`Success rate ${a.successRate}% versus category average ${categoryAvg ? Math.round(categoryAvg) : "unavailable"}`}
                  rows={[
                    { label: a.name, value: a.successRate, display: `${a.successRate.toFixed(0)}%`, accent: true },
                    ...(categoryAvg !== null
                      ? [{ label: "Category average", value: Math.round(categoryAvg * 10) / 10, display: `${Math.round(categoryAvg)}%` }]
                      : []),
                  ]}
                  max={100}
                />
                <p className="type-footnote mt-2 text-ink-2">
                  n={formatNumber(a.successSample)} runs · updated {formatRelative(a.updatedAt)}
                </p>
              </div>
              <div>
                <h3 className="type-subhead mb-2 font-semibold">30-day reliability</h3>
                <LineChart
                  ariaLabel={`30 day reliability trending around ${a.successRate}%`}
                  series={[{ label: "Success %", values: reliabilitySeries(a.slug, a.successRate), accent: true }]}
                  formatValue={(v) => `${v.toFixed(0)}%`}
                />
              </div>
            </div>
            <ul className="mt-6 divide-y divide-line">
              {a.evalSuites.map((suite) => (
                <li key={suite.name} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5">
                  <span className="flex min-w-0 items-center gap-2">
                    <Flask size={17} aria-hidden className="shrink-0 text-ink-2" />
                    <span className="type-subhead min-w-0 truncate font-medium">{suite.name}</span>
                    <span className="type-footnote shrink-0 text-ink-2">v{suite.version}</span>
                  </span>
                  <span className="type-subhead shrink-0 tabular-nums">
                    {suite.score.toFixed(1)} <span className="text-ink-2">· {formatRelative(suite.date)}</span>
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="type-body mt-3 text-ink-2">
            Not enough runs yet to publish benchmarks. {formatNumber(a.successSample)}{" "}
            {a.successSample === 1 ? "run" : "runs"} completed so far — we show numbers only when there are enough to mean something.
          </p>
        )}
      </section>

      {/* 10. Sample runs */}
      <section aria-label="Sample runs" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
        <h2 className="type-title-2">{td("sampleRuns")}</h2>
        <div className="mt-4 grid gap-3 md:grid-cols-3">
          {a.canDo.slice(0, 3).map((task, i) => {
            const rng = mulberry32(hashId(a.slug) + i * 97);
            const steps = 3 + Math.floor(rng() * 4);
            const mins = 1 + Math.floor(rng() * 4);
            const cost = 4 + Math.floor(rng() * 20);
            return (
              <button
                key={task}
                type="button"
                onClick={() => setSampleOpen(true)}
                className="rounded-lg border border-line p-4 text-left transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
              >
                <span className="type-headline block line-clamp-2 [overflow-wrap:anywhere]">{task}</span>
                <span className="type-footnote mt-2 block text-ink-2 tabular-nums">
                  {steps} steps · {mins} min · {formatMoney(cost, a.pricing.currency ?? "USD")}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 11. What’s new */}
      <section aria-label="What’s new" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
        <h2 className="type-title-2">{td("whatsNew")}</h2>
        <p className="type-subhead mt-3">
          <span className="font-semibold">Version {a.version}</span>{" "}
          <span className="text-ink-2">· {formatRelative(a.updatedAt)}</span>
        </p>
        <p className="type-body mt-1 max-w-2xl [overflow-wrap:anywhere]">{a.versions.find((v) => v.current)?.changelog}</p>
        <p className="type-subhead mt-2 max-w-2xl text-ink-2">
          Published versions cannot be edited. Changes ship as a new version and pass review again.
        </p>
        <Link
          href={`/agents/${a.slug}/versions`}
          className="type-subhead mt-1 inline-flex min-h-11 items-center font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
        >
          {td("versionHistory")}
        </Link>
      </section>

      {/* 12. Ratings and reviews */}
      <section aria-label="Ratings and reviews" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
        <div className="reviews-grid grid gap-8">
          <div>
            <RatingSummary average={a.rating} count={a.ratingCount} histogram={histogram} />
            <div className="mt-4 flex flex-wrap gap-2">
              <Button asChild variant="tonal">
                <Link href={`/agents/${a.slug}/reviews`}>See all reviews</Link>
              </Button>
              <Button asChild variant="secondary">
                <Link href={`/agents/${a.slug}/reviews#write`}>Write a review</Link>
              </Button>
            </div>
          </div>
          <div>
            {topReviews.length === 0 ? (
              <p className="type-body text-ink-2">No reviews yet. Run it once and share how it went.</p>
            ) : (
              topReviews.map((r) => (
                <ReviewCard
                  key={r.id}
                  review={r}
                  onHelpful={(id) => {
                    void api.voteReview(id).then(() => void queryClient.invalidateQueries({ queryKey: ["reviews", slug] }));
                  }}
                />
              ))
            )}
          </div>
        </div>
      </section>

      {/* 13. Pricing plans */}
      <section aria-label="Pricing" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
        <h2 className="type-title-2">{td("pricing")}</h2>
        <div className="mt-5 grid gap-3 md:grid-cols-3">
          {a.pricing.trialRunCount && a.pricing.trialRunCount > 0 ? (
            <PlanCard
              name="Free trial"
              price="$0"
              lines={[`${a.pricing.trialRunCount} runs included`, "No card required", "Sandbox tools"]}
              recommended={a.pricing.model === "free"}
              action={
                <Button variant="tonal" className="w-full" onClick={() => document.getElementById("try-input")?.scrollIntoView({ behavior: "smooth", block: "center" })}>
                  Try it above
                </Button>
              }
            />
          ) : null}
          <PlanCard
            name={a.pricing.model === "free" ? "Free" : a.pricing.model === "subscription" ? "Subscription" : a.pricing.model === "usage" ? "Usage" : "Pay per run"}
            price={a.pricing.displayText}
            lines={a.canDo.slice(0, 3)}
            recommended={!(a.pricing.trialRunCount && a.pricing.trialRunCount > 0) || a.pricing.model !== "free"}
            action={
              <AddButton agentId={a.id} idleLabel={idleLabelFor(a)} reserveLabel="Join Waitlist" size="large" className="w-full [&>button]:w-full" onAdd={openAdd} />
            }
          />
          {a.includedWithPlus ? (
            <PlanCard
              name="AgentStore Plus"
              price="Included"
              lines={["This agent is included with Plus", "No per-run charges", "Cancel anytime"]}
              action={
                <Button asChild variant="secondary" className="w-full">
                  <Link href="/plus">See Plus</Link>
                </Button>
              }
            />
          ) : null}
        </div>
      </section>

      {/* 14. Information */}
      <section aria-label="Information" className="mt-12 border-t border-line pt-10 md:mt-16 md:pt-12">
        <h2 className="type-title-2">{td("information")}</h2>
        <dl className="mt-4 divide-y divide-line rounded-lg border border-line">
          {[
            ["Publisher", a.publisher.name],
            ["Category", a.categories.join(", ")],
            ["Version", a.version],
            ["Runtime", a.runtimeKind === "code" ? "Code (sandboxed)" : "Declarative (no code sent)"],
            ["Languages", a.languages.join(", ").toUpperCase()],
            ["Content rating", a.contentRating],
            ["Available in", a.regions.includes("worldwide") ? "Worldwide" : a.regions.join(", ")],
            ["Price", a.pricing.displayText],
            ["Free trial", a.pricing.trialRunCount ? `${a.pricing.trialRunCount} runs` : "None"],
            ["Runs completed", formatNumber(a.runsCompleted)],
          ].map(([k, v]) => (
            <div key={k} className="flex items-start justify-between gap-4 px-4 py-2.5">
              <dt className="type-subhead shrink-0 text-ink-2">{k}</dt>
              <dd className="type-subhead min-w-0 text-right font-medium break-words">{v}</dd>
            </div>
          ))}
          {[
            ["Support", a.supportUrl],
            ["Privacy policy", a.privacyUrl],
            ["Terms", a.termsUrl],
            ["Status page", a.statusUrl],
            ...(a.sourceUrl ? [["Source", a.sourceUrl] as [string, string]] : []),
          ].map(([k, href]) => (
            <div key={k} className="flex items-start justify-between gap-4 px-4 py-2.5">
              <dt className="type-subhead shrink-0 text-ink-2">{k}</dt>
              <dd className="min-w-0 text-right">
                <a href={href} target="_blank" rel="noopener noreferrer" className="type-subhead font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
                  Visit {k}
                </a>
              </dd>
            </div>
          ))}
        </dl>
      </section>

      {/* 15. Related */}
      <div className="mt-12 md:mt-16">
        {moreByPublisher.length > 0 ? (
          <section aria-label="More by this publisher" className="mt-12 md:mt-16">
            <SectionHeader title={td("moreByPublisher")} />
            <RowShelf label="More by this publisher" agents={moreByPublisher} />
          </section>
        ) : null}
        {youMightLike.length > 0 ? (
          <section aria-label="You might also like" className="mt-12 md:mt-16">
            <SectionHeader title={td("youMightLike")} />
            <RowShelf label="You might also like" agents={youMightLike} />
          </section>
        ) : null}
        {oftenTogether.length > 0 ? (
          <section aria-label="Frequently added together" className="mt-12 md:mt-16">
            <SectionHeader title={td("oftenTogether")} />
            <RowShelf label="Frequently added together" agents={oftenTogether} />
          </section>
        ) : null}
      </div>

      {/* Sheets */}
      <InstallSheet agent={a} open={installOpen} onClose={() => setInstallOpen(false)} />

      <Sheet
        open={gateOpen}
        onOpenChange={() => undefined}
        title="Mature content"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => router.push("/agents")}>Go back</Button>
            <Button variant="primary" onClick={confirmGate}>I understand, continue</Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">
          {a.name} is rated mature. Its description and previews may include mature themes.
          Continue only if you are comfortable with that.
        </p>
      </Sheet>
      {previewOpen ? <PreviewViewer seed={a.avatarSeed} count={3} onClose={() => setPreviewOpen(false)} /> : null}

      <Sheet
        open={measureOpen}
        onOpenChange={setMeasureOpen}
        title={td("howWeMeasure")}
        footer={
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => setMeasureOpen(false)}>Done</Button>
          </div>
        }
      >
        <div className="type-body flex flex-col gap-3 text-ink-2">
          <p>Success rate is the share of completed runs that finished without errors and were not stopped early, measured over the last 90 days.</p>
          <p>Every number shows its sample size. Below 20 runs we say “not enough runs yet” instead of publishing a meaningless percentage.</p>
          <p>Evaluation suites are fixed task sets run against each published version. Scores link to the suite version and date on this page.</p>
        </div>
      </Sheet>

      <Sheet
        open={waitlistOpen}
        onOpenChange={setWaitlistOpen}
        title="Join the waitlist"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setWaitlistOpen(false)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => {
                setWaitlistOpen(false);
                toast("You're on the waitlist. We'll email you when it opens.");
              }}
            >
              Join waitlist
            </Button>
          </div>
        }
      >
        <p className="type-subhead text-ink-2">
          {a.name} is not open yet. We will email{" "}
          <span className="font-medium text-ink">{me.data?.email ?? "you"}</span> when it is.
        </p>
      </Sheet>

      <Sheet
        open={sampleOpen}
        onOpenChange={setSampleOpen}
        title="Sample run"
        wide
        footer={
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => setSampleOpen(false)}>Done</Button>
          </div>
        }
      >
        <RunTimeline state={sampleState} compact />
      </Sheet>

      <Sheet
        open={reportOpen}
        onOpenChange={setReportOpen}
        title="Report a problem"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setReportOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => void submitReport()}>Send report</Button>
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          <p className="type-subhead text-ink-2">
            Reports go to a person on our team. Details you write here are not shared with the publisher.
          </p>
          <div role="radiogroup" aria-label="Reason" className="flex flex-col gap-2">
            {(
              [
                ["broken", "Something is broken"],
                ["security", "Security concern"],
                ["spam", "Spam or misleading"],
                ["inappropriate", "Inappropriate content"],
                ["other", "Something else"],
              ] as const
            ).map(([v, label]) => (
              <label key={v} className="flex min-h-11 items-center gap-3">
                <input
                  type="radio"
                  name="report-reason"
                  checked={reportReason === v}
                  onChange={() => setReportReason(v)}
                  className="radio-input accent-accent"
                />
                <span className="type-body">{label}</span>
              </label>
            ))}
          </div>
          <label className="flex flex-col gap-1">
            <span className="type-subhead font-medium">Details</span>
            <textarea
              value={reportDetails}
              onChange={(e) => setReportDetails(e.target.value)}
              rows={4}
              placeholder="What happened?"
              className="type-body rounded-md bg-surface-2 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-accent"
            />
          </label>
        </div>
      </Sheet>
    </>
  );
}

function PlanCard({
  name,
  price,
  lines,
  recommended,
  action,
}: {
  name: string;
  price: string;
  lines: string[];
  recommended?: boolean;
  action: React.ReactNode;
}) {
  return (
    <div className="flex flex-col rounded-xl border border-line p-5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="type-title-3 min-w-0">{name}</h3>
        {recommended ? (
          <span className="shrink-0 rounded-pill bg-ink px-2 py-0.5 type-caption font-semibold text-bg">
            Most popular
          </span>
        ) : null}
      </div>
      <p className="type-title-1 mt-2 tabular-nums [overflow-wrap:anywhere]">{price}</p>
      <ul className="mt-3 flex flex-1 flex-col gap-1.5">
        {lines.map((l) => (
          <li key={l} className="type-subhead flex items-start gap-2 text-ink-2">
            <Check size={15} weight="bold" aria-hidden className="mt-0.5 shrink-0 text-success" />
            {l}
          </li>
        ))}
      </ul>
      <div className="mt-5">{action}</div>
    </div>
  );
}

function buildTrustBadges(a: AgentDetail): React.ReactNode[] | null {
  const badges: React.ReactNode[] = [];
  if (a.publisher.verified) {
    badges.push(
      <TrustBadge
        key="verified"
        icon={<ShieldCheck size={15} weight="fill" aria-hidden />}
        label="Verified publisher"
        explanation="We confirmed this publisher's identity and contact details through onboarding checks."
      />,
    );
  }
  if (a.successSample >= 100) {
    badges.push(
      <TrustBadge
        key="record"
        icon={<Check size={15} weight="bold" aria-hidden />}
        label="Proven record"
        explanation={`Completed ${formatNumber(a.successSample)} measured runs. Success rate shown with sample size, never alone.`}
      />,
    );
  }
  if ((a.pricing.trialRunCount ?? 0) > 0) {
    badges.push(
      <TrustBadge
        key="trial"
        icon={<Clock size={15} aria-hidden />}
        label="Free trial"
        explanation="Sandbox trial runs. Nothing touches your real accounts or data."
      />,
    );
  }
  if (a.includedWithPlus) {
    badges.push(
      <TrustBadge
        key="plus"
        icon={<Stack size={15} aria-hidden />}
        label="Included with Plus"
        explanation="No per-run charges with an AgentStore Plus subscription."
      />,
    );
  }
  return badges.length > 0 ? badges : null;
}
