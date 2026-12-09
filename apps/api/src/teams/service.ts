import { eq } from "drizzle-orm";
import type { Team } from "@agentstore/contracts";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import { agents, runs, teams } from "../db/schema.js";
import { getProvider, type ModelProvider } from "../runtime/provider.js";
import { createRun, executeRun, resumeRun } from "../runtime/service.js";
import { installAgent } from "../installations/service.js";
import { topoSort, validateTeam, type TeamDef } from "./dag.js";

/**
 * Teams service (M11): validated DAG definitions, combined-permission
 * installs (member agents pinned + frozen grants), topo-ordered
 * execution with a shared budget, per-node runs as traces, and
 * resume-after-approval for paused nodes.
 */

export class TeamError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "TeamError";
  }
}

export const TEAM_SEEDS: TeamDef[] = [
  {
    slug: "morning-brief",
    name: "Morning Brief",
    summary: "Reads the inbox and your queue, then drafts one brief for the day.",
    members: [
      { agentSlug: "inbox-triage", role: "signals" },
      { agentSlug: "research-digest", role: "reading" },
      { agentSlug: "brief-builder", role: "writer" },
    ],
    edges: [
      { from: "inbox-triage", to: "brief-builder", handoff: "urgent threads" },
      { from: "research-digest", to: "brief-builder", handoff: "cited findings" },
    ],
    budgetMinor: 500,
  },
  {
    slug: "money-check",
    name: "Money Check",
    summary: "Finds duplicate charges, then reconciles the books nightly.",
    members: [
      { agentSlug: "expense-scout", role: "finder" },
      { agentSlug: "ledger-lookout", role: " reconciler" },
    ],
    edges: [{ from: "expense-scout", to: "ledger-lookout", handoff: "suspect charges" }],
    budgetMinor: 300,
  },
  {
    slug: "trip-studio",
    name: "Trip Studio",
    summary: "Finds local stops, then shapes them into a budgeted itinerary.",
    members: [
      { agentSlug: "wander-guide", role: "scout" },
      { agentSlug: "trip-forge", role: "planner" },
    ],
    edges: [{ from: "wander-guide", to: "trip-forge", handoff: "stops and hours" }],
    budgetMinor: 400,
  },
];

function toContract(row: typeof teams.$inferSelect): Team {
  const def = row.definition as TeamDef;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    summary: row.summary,
    members: def.members.map((m) => ({ agentSlug: m.agentSlug, role: m.role.trim() })),
    edges: def.edges.map((e) => ({
      from: e.from,
      to: e.to,
      handoff: typeof e.handoff === "string" ? e.handoff : JSON.stringify(e.handoff),
    })),
    costPerRunMinor: row.costPerRunMinor,
    rating: null,
    ratingCount: 0,
  };
}

export async function importTeam(db: Db, raw: unknown, actor: string): Promise<Team> {
  const def = validateTeam(raw);
  // Every member agent must exist and have a published version.
  for (const m of def.members) {
    const rows = await db.select({ id: agents.id, suspended: agents.suspended }).from(agents).where(eq(agents.slug, m.agentSlug));
    if (!rows[0] || rows[0].suspended) {
      throw new TeamError("member_not_found", `Member agent ${m.agentSlug} is not published.`);
    }
  }
  const [row] = await db
    .insert(teams)
    .values({
      slug: def.slug,
      name: def.name,
      summary: def.summary,
      definition: def,
      costPerRunMinor: def.budgetMinor ?? 0,
    })
    .onConflictDoUpdate({
      target: teams.slug,
      set: { name: def.name, summary: def.summary, definition: def, costPerRunMinor: def.budgetMinor ?? 0 },
    })
    .returning();
  if (!row) throw new Error("team upsert returned nothing");
  await recordAudit(db, {
    actor,
    action: "team.imported",
    target: "team",
    inputSummary: { slug: def.slug, members: def.members.length },
    result: "ok",
  });
  return toContract(row);
}

export async function listTeams(db: Db): Promise<Team[]> {
  const rows = await db.select().from(teams);
  return rows.map(toContract).sort((a, b) => a.name.localeCompare(b.name));
}

export async function getTeam(db: Db, slug: string): Promise<Team | null> {
  const rows = await db.select().from(teams).where(eq(teams.slug, slug));
  return rows[0] ? toContract(rows[0]) : null;
}

export interface InstallTeamResult {
  team: Team;
  installations: Array<{ agentSlug: string; installationId: string; version: string }>;
  combinedPermissions: Array<{ agentSlug: string; scope: string; resourcePattern: string; risk: string }>;
}

export async function installTeam(
  db: Db,
  input: { workspaceId: string; teamSlug: string; actor: string },
): Promise<InstallTeamResult> {
  const team = await getTeam(db, input.teamSlug);
  if (!team) throw new TeamError("not_found", "Team not found.");

  const installationsOut: InstallTeamResult["installations"] = [];
  const combinedPermissions: InstallTeamResult["combinedPermissions"] = [];
  for (const member of team.members) {
    const { installation, manifest } = await installAgent(db, {
      workspaceId: input.workspaceId,
      actor: input.actor,
      agentSlug: member.agentSlug,
    });
    installationsOut.push({ agentSlug: member.agentSlug, installationId: installation.id, version: manifest.version });
    for (const p of manifest.permissions) {
      combinedPermissions.push({
        agentSlug: member.agentSlug,
        scope: p.scope,
        resourcePattern: p.resourcePattern,
        risk: p.risk,
      });
    }
  }
  await recordAudit(db, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    action: "team.installed",
    target: "team",
    inputSummary: { teamSlug: input.teamSlug, members: team.members.length },
    result: "ok",
  });
  return { team, installations: installationsOut, combinedPermissions };
}

export interface TeamNodeTrace {
  agentSlug: string;
  role: string;
  runId: string;
  status: string;
}

export interface TeamRunState {
  teamRunId: string;
  teamSlug: string;
  status: string; // mirrors underlying run status
  costMinor: number;
  budgetMinor: number | null;
  nodes: TeamNodeTrace[];
}

interface TeamRunInput {
  kind: "team";
  teamSlug: string;
  task: string;
  budgetMinor: number | null;
  nodes: TeamNodeTrace[];
  costMinor: number;
}

async function loadTeamRun(db: Db, teamRunId: string) {
  const rows = await db.select().from(runs).where(eq(runs.id, teamRunId));
  const run = rows[0];
  if (!run) throw new TeamError("not_found", "Team run not found.");
  return run;
}

function parseTeamInput(run: typeof runs.$inferSelect): TeamRunInput {
  return run.input as unknown as TeamRunInput;
}

async function saveTeamInput(db: Db, runId: string, input: TeamRunInput): Promise<void> {
  await db.update(runs).set({ input: input as unknown as Record<string, unknown> }).where(eq(runs.id, runId));
}

export async function executeTeam(
  db: Db,
  input: { workspaceId: string; teamSlug: string; task: string; actor: string },
  provider: ModelProvider = getProvider({}),
): Promise<TeamRunState> {
  const team = await getTeam(db, input.teamSlug);
  if (!team) throw new TeamError("not_found", "Team not found.");
  const def = (await db.select().from(teams).where(eq(teams.slug, input.teamSlug)))[0]?.definition as TeamDef;
  const order = topoSort(def);
  if (!order) throw new TeamError("cycle_detected", "Team graph is cyclic.");

  const { run: teamRun } = await createRun(db, {
    workspaceId: input.workspaceId,
    agentSlug: order[0] ?? "",
    task: input.task,
    actor: input.actor,
  });
  const state: TeamRunInput = {
    kind: "team",
    teamSlug: input.teamSlug,
    task: input.task,
    budgetMinor: def.budgetMinor ?? null,
    nodes: [],
    costMinor: 0,
  };
  await saveTeamInput(db, teamRun.id, state);
  // The placeholder node run created by createRun is repurposed as the
  // team run itself; mark its input contract-field for traceability.
  return continueTeamRun(db, teamRun.id, provider, input.actor, 0, state);
}

async function continueTeamRun(
  db: Db,
  teamRunId: string,
  provider: ModelProvider,
  actor: string,
  fromIndex: number,
  input?: TeamRunInput,
): Promise<TeamRunState> {
  const teamRunRow = await loadTeamRun(db, teamRunId);
  const state: TeamRunInput = input ?? parseTeamInput(teamRunRow);
  const def = (await db.select().from(teams).where(eq(teams.slug, state.teamSlug)))[0]?.definition as TeamDef;
  const order = topoSort(def) ?? [];

  for (let i = fromIndex; i < order.length; i += 1) {
    const slug = order[i] as string;
    const member = def.members.find((m) => m.agentSlug === slug);
    const { run: nodeRun } = await createRun(db, {
      workspaceId: teamRunRow.workspaceId,
      agentSlug: slug,
      task: `${state.task} [team step ${member?.role ?? slug}]`,
      actor,
    });
    const finished = await executeRun(db, nodeRun.id, provider, actor);
    state.nodes.push({
      agentSlug: slug,
      role: member?.role.trim() ?? "",
      runId: finished.id,
      status: finished.status,
    });
    state.costMinor += finished.costMinor;

    if (finished.status === "waiting_approval") {
      await saveTeamInput(db, teamRunId, state);
      await db.update(runs).set({ status: "waiting_approval", costMinor: state.costMinor }).where(eq(runs.id, teamRunId));
      return {
        teamRunId,
        teamSlug: state.teamSlug,
        status: "waiting_approval",
        costMinor: state.costMinor,
        budgetMinor: state.budgetMinor,
        nodes: state.nodes,
      };
    }

    if (state.budgetMinor !== null && state.costMinor > state.budgetMinor) {
      await saveTeamInput(db, teamRunId, state);
      await db
        .update(runs)
        .set({ status: "failed", costMinor: state.costMinor, output: { error: "budget_exceeded" } })
        .where(eq(runs.id, teamRunId));
      return {
        teamRunId,
        teamSlug: state.teamSlug,
        status: "failed",
        costMinor: state.costMinor,
        budgetMinor: state.budgetMinor,
        nodes: state.nodes,
      };
    }
    await saveTeamInput(db, teamRunId, state);
  }

  await db.update(runs).set({ status: "completed", costMinor: state.costMinor }).where(eq(runs.id, teamRunId));
  return {
    teamRunId,
    teamSlug: state.teamSlug,
    status: "completed",
    costMinor: state.costMinor,
    budgetMinor: state.budgetMinor,
    nodes: state.nodes,
  };
}

export async function resumeTeamRun(
  db: Db,
  teamRunId: string,
  actor: string,
  provider: ModelProvider = getProvider({}),
  workspaceId?: string,
): Promise<TeamRunState> {
  const teamRunRow = await loadTeamRun(db, teamRunId);
  if (workspaceId && teamRunRow.workspaceId !== workspaceId) {
    throw new TeamError("not_found", "Team run not found.");
  }
  const state = parseTeamInput(teamRunRow);
  const last = state.nodes[state.nodes.length - 1];
  if (!last) throw new TeamError("not_found", "Team run has no nodes.");

  const resumed = await resumeRun(db, last.runId, actor);
  last.status = resumed.status;
  // Node cost was already accounted at pause time; resume does not
  // re-charge provider cost in this model.

  if (resumed.status !== "completed") {
    await saveTeamInput(db, teamRunId, state);
    await db.update(runs).set({ status: resumed.status, costMinor: state.costMinor }).where(eq(runs.id, teamRunId));
    return {
      teamRunId,
      teamSlug: state.teamSlug,
      status: resumed.status,
      costMinor: state.costMinor,
      budgetMinor: state.budgetMinor,
      nodes: state.nodes,
    };
  }
  return continueTeamRun(db, teamRunId, provider, actor, state.nodes.length, state);
}

export async function getTeamRun(db: Db, teamRunId: string, workspaceId?: string): Promise<TeamRunState | null> {
  const rows = await db.select().from(runs).where(eq(runs.id, teamRunId));
  const run = rows[0];
  if (!run) return null;
  if (workspaceId && run.workspaceId !== workspaceId) return null;
  const input = run.input as unknown as Partial<TeamRunInput>;
  if (input.kind !== "team") return null;
  return {
    teamRunId: run.id,
    teamSlug: input.teamSlug ?? "",
    status: run.status,
    costMinor: run.costMinor,
    budgetMinor: input.budgetMinor ?? null,
    nodes: input.nodes ?? [],
  };
}
