"use client";

/**
 * /teams: published agent teams from the public catalogue
 * (GET /v1/teams). This is a read-only catalogue in the developer
 * portal: it does not mean your organization belongs to a team, and
 * installing a team is a workspace action (owner/admin in a workspace),
 * not something this page does. A service failure is shown as
 * "not connected yet", never as an empty catalogue.
 */

import { useEffect, useState } from "react";
import { Badge, Button } from "@agentstore/ui";
import {
  asRecord,
  devApiRequest,
  isUnavailableError,
  pickString,
  problemMessage,
} from "@/lib/devApi";

interface CatalogueTeamMember {
  agentSlug: string;
  role: string;
}

interface CatalogueTeam {
  slug: string;
  name: string;
  summary: string;
  members: CatalogueTeamMember[];
  costPerRunMinor?: number;
  rating: number | null;
  ratingCount: number;
  waitlist: boolean;
}

function normalizeTeam(raw: unknown): CatalogueTeam | null {
  const record = asRecord(raw);
  const slug = pickString(record, ["slug"]);
  const name = pickString(record, ["name"]);
  if (!slug || !name) return null;
  const membersRaw = record["members"];
  const members: CatalogueTeamMember[] = Array.isArray(membersRaw)
    ? membersRaw.flatMap((entry) => {
        const member = asRecord(entry);
        const agentSlug = pickString(member, ["agentSlug", "slug"]);
        if (!agentSlug) return [];
        return [
          {
            agentSlug,
            role: pickString(member, ["role"]) ?? "member",
          },
        ];
      })
    : [];
  const costRaw = record["costPerRunMinor"];
  const ratingRaw = record["rating"];
  const ratingCountRaw = record["ratingCount"];
  return {
    slug,
    name,
    summary: pickString(record, ["summary", "tagline", "description"]) ?? "",
    members,
    costPerRunMinor:
      typeof costRaw === "number" && Number.isFinite(costRaw) ? costRaw : undefined,
    rating:
      typeof ratingRaw === "number" && Number.isFinite(ratingRaw) ? ratingRaw : null,
    ratingCount:
      typeof ratingCountRaw === "number" && Number.isFinite(ratingCountRaw)
        ? ratingCountRaw
        : 0,
    waitlist: record["waitlist"] === true,
  };
}

function normalizeItems(result: unknown): CatalogueTeam[] {
  const rawItems = Array.isArray(result)
    ? result
    : asRecord(result)["items"];
  if (!Array.isArray(rawItems)) return [];
  return rawItems.flatMap((entry) => {
    const team = normalizeTeam(entry);
    return team ? [team] : [];
  });
}

export default function TeamsPage() {
  const [teams, setTeams] = useState<CatalogueTeam[]>([]);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  async function loadTeams() {
    setLoading(true);
    setUnavailable(null);
    setLoadError(null);
    try {
      const result = await devApiRequest<unknown>("/v1/teams");
      setTeams(normalizeItems(result));
    } catch (error) {
      setTeams([]);
      if (isUnavailableError(error)) {
        setUnavailable(
          `${problemMessage(error)} The team catalogue could not be loaded — this is not an empty catalogue.`,
        );
      } else {
        setLoadError(problemMessage(error));
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadTeams();
    // Mount-only catalogue read; no organization is involved.
  }, []);

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Teams</h1>
          <p>
            Published agent teams you can install into a workspace. Being
            listed here does not mean your organization belongs to a team.
          </p>
        </div>
      </div>

      <section className="panel" aria-labelledby="teams-catalogue-title">
        <h2 id="teams-catalogue-title">Team catalogue</h2>
        <p>
          Read-only. Installing a team happens in a workspace (workspace
          owner or admin), and a team run charges its per-run budget to that
          workspace.
        </p>

        {unavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Team catalogue not connected yet</p>
            <p>{unavailable}</p>
            <Button type="button" variant="secondary" size="large" onClick={() => void loadTeams()}>
              Try again
            </Button>
          </div>
        ) : null}

        {loadError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Teams could not be loaded</p>
            <p>{loadError}</p>
            <Button type="button" variant="secondary" size="large" onClick={() => void loadTeams()}>
              Try again
            </Button>
          </div>
        ) : null}

        {loading ? <p role="status">Loading teams…</p> : null}

        {!loading && !unavailable && !loadError && teams.length === 0 ? (
          <p className="field-note">
            No teams are published in the catalogue yet. Published teams
            will appear here.
          </p>
        ) : null}

        {teams.length > 0 ? (
          <ul className="catalog-list">
            {teams.map((team) => (
              <li key={team.slug} className="catalog-row">
                <div className="catalog-main">
                  <span className="catalog-title">{team.name}</span>{" "}
                  <code>{team.slug}</code>{" "}
                  <span className="catalog-badges">
                    {typeof team.rating === "number" && team.ratingCount > 0 ? (
                      <Badge tone="success">
                        {team.rating} · {team.ratingCount}{" "}
                        {team.ratingCount === 1 ? "rating" : "ratings"}
                      </Badge>
                    ) : (
                      <Badge tone="neutral">No rating yet</Badge>
                    )}
                    {team.waitlist ? <Badge tone="warning">Waitlist</Badge> : null}
                  </span>
                  {team.summary ? (
                    <p className="catalog-meta">{team.summary}</p>
                  ) : null}
                  {team.members.length > 0 ? (
                    <ul
                      className="chip-list"
                      aria-label={`Members of ${team.name}`}
                    >
                      {team.members.map((member) => (
                        <li key={`${member.agentSlug}-${member.role}`}>
                          <span className="studio-scope-chip">
                            {member.agentSlug} — {member.role}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="catalog-meta">No members listed.</div>
                  )}
                  <div className="catalog-meta">
                    {typeof team.costPerRunMinor === "number"
                      ? `Price per run: ${team.costPerRunMinor.toLocaleString()} minor units`
                      : "Price per run not reported"}
                    {" · "}
                    {team.members.length}{" "}
                    {team.members.length === 1 ? "member agent" : "member agents"}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </>
  );
}
