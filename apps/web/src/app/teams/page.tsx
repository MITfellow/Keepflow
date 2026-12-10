"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { UsersThree, Warning } from "phosphor-react";
import { PageHeader } from "@/components/shell/AppShell";
import { SectionHeader } from "@/components/patterns/SectionHeader";
import { Shelf } from "@/components/patterns/Shelf";
import { Skeleton } from "@/components/ui/Progress";
import { StateBlock } from "@/components/ui/Feedback";
import { Button } from "@/components/ui/Button";
import { TeamCard, TeamAvatarStack } from "@/components/domain/TeamCard";
import { useTeams } from "@/lib/api/hooks";
import { useStoryTone } from "@/components/domain/AgentArt";

/**
 * Teams list (brief §9.3): statement hero with a quiet static diagram,
 * then shelves of TeamCards.
 */
export default function TeamsPage() {
  const t = useTranslations("nav");
  const tt = useTranslations("teamsPage");
  const teams = useTeams();
  const tone = useStoryTone(220);
  const list = teams.data?.items ?? [];
  const heroTeam = list[0];

  return (
    <>
      <PageHeader title={t("teams")} />

      {/* Statement hero */}
      <section aria-label="Introduction" className="mt-2">
        <div
          className="rounded-xl p-6 md:p-10"
          style={{ background: tone.bg, color: tone.glyph }}
        >
          <h2 className="type-display max-w-2xl">{tt("heroTitle")}</h2>
          <p className="type-body mt-3 max-w-xl opacity-90">
            {tt("heroBody")}
          </p>
          {heroTeam ? (
            <div className="mt-6 flex items-center gap-2" aria-hidden>
              <TeamAvatarStack slugs={heroTeam.members.map((m) => m.agentSlug)} size={40} max={5} />
            </div>
          ) : null}
        </div>
      </section>

      {teams.isLoading ? (
        <div aria-hidden className="mt-10 flex gap-4 overflow-hidden">
          {[0, 1].map((i) => (
            <Skeleton key={i} className="h-56 w-80 shrink-0 rounded-xl md:w-96" />
          ))}
        </div>
      ) : teams.isError ? (
        <StateBlock
          icon={<Warning size={64} weight="light" aria-hidden />}
          title="Teams could not load"
          body="Check your connection and try again."
          action={<Button variant="tonal" onClick={() => void teams.refetch()}>Retry</Button>}
        />
      ) : list.length === 0 ? (
        <StateBlock
          icon={<UsersThree size={64} weight="light" aria-hidden />}
          title="No teams yet"
          body="Teams that chain agents together will appear here. Browse agents to build your own workflow."
          action={
            <Button asChild variant="tonal">
              <Link href="/agents">Browse agents</Link>
            </Button>
          }
        />
      ) : (
        <>
          <section aria-label="All teams" className="mt-10">
            <SectionHeader title={tt("allTeams")} description={tt("teamsCount", { count: teams.data?.total ?? list.length })} first />
            <Shelf label="All teams">
              {list.map((team) => (
                <TeamCard key={team.id} team={team} />
              ))}
            </Shelf>
          </section>
          <section aria-label="Top rated teams" className="mt-10">
            <SectionHeader title={tt("topRated")} />
            <Shelf label="Top rated teams">
              {[...list]
                .sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1))
                .slice(0, 10)
                .map((team) => (
                  <TeamCard key={team.id} team={team} />
                ))}
            </Shelf>
          </section>
        </>
      )}
    </>
  );
}
