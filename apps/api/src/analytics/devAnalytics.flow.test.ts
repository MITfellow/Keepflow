import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agreementAcceptances,
  agents,
  agentVersions,
  auditEvents,
  evalResults,
  installations,
  organizationDomains,
  organizationInvitations,
  organizationMembers,
  organizations,
  publishers,
  runs,
  sessions,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";
import {
  agentMetricRollups,
  assertMetricEquality,
  type AgentAnalytics,
} from "./service.js";

/**
 * Developer Portal analytics flows (D10) against the real database:
 * org + draft agents via the real /dev/v1 API (devListings pattern),
 * runs inserted directly with input.agentSlug across ≥10 distinct
 * workspaces → metrics present and UI == JSON export == CSV values;
 * an agent with <10 workspaces is suppressed (values null, never 0);
 * cross-org analytics 404s; POST rollup recomputes; rollup rows are
 * persisted. Skipped when DATABASE_URL is unset. Requires migration
 * 0025. Routes are registered on the buildApp instance here because
 * index.ts wiring is the coordinator's step (no index edit in this
 * workstream).
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("dev analytics (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  // Routes registered centrally in index.ts (coordinator wiring); registering
  // again here would duplicate every route.
  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  const agentSlugs: string[] = [];
  const workspaceIds: string[] = [];

  let userA = { id: "", cookie: "" };
  let userB = { id: "", cookie: "" };
  let orgA = "";
  let orgB = "";
  const T = 60_000;

  const bigSlug = `d10-big-agent-${stamp}`;
  const smallSlug = `d10-small-agent-${stamp}`;

  function nextEmail(tag: string): string {
    seq += 1;
    return `d10-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(tag: string): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({ email, name: `D10 ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
      .returning({ id: users.id });
    if (!user) throw new Error("user insert failed");
    const token = randomBytes(32).toString("hex");
    await db.insert(sessions).values({
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });
    userIds.push(user.id);
    emails.push(email);
    return { id: user.id, email, cookie: `as_session=${token}` };
  }

  const H = (cookie: string) => ({ cookie });

  async function makeOrg(cookie: string, tag: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: `D10 ${tag} Org ${stamp}`, countryRegion: "US" },
      headers: H(cookie),
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = (res.json() as { id: string }).id;
    orgIds.push(id);
    return id;
  }

  async function agentIdOf(slug: string): Promise<string> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const rows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, slug));
    if (!rows[0]) throw new Error(`agent missing: ${slug}`);
    return rows[0].id;
  }

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      const agentRows = agentSlugs.length
        ? await db.select({ id: agents.id }).from(agents).where(inArray(agents.slug, agentSlugs))
        : [];
      const agentIds = agentRows.map((r) => r.id);
      if (agentIds.length) {
        await db.delete(agentMetricRollups).where(inArray(agentMetricRollups.agentId, agentIds));
        await db.delete(evalResults).where(inArray(evalResults.agentId, agentIds));
        await db.delete(installations).where(inArray(installations.agentId, agentIds));
      }
      if (workspaceIds.length) {
        await db.delete(runs).where(inArray(runs.workspaceId, workspaceIds));
      }
      if (agentIds.length) {
        await db.delete(agentVersions).where(inArray(agentVersions.agentId, agentIds));
        await db.delete(agents).where(inArray(agents.id, agentIds));
      }
      if (orgIds.length) {
        await db.delete(publishers).where(inArray(publishers.organizationId, orgIds));
        await db.delete(agreementAcceptances).where(inArray(agreementAcceptances.organizationId, orgIds));
        await db.delete(organizationDomains).where(inArray(organizationDomains.organizationId, orgIds));
        await db.delete(organizationInvitations).where(inArray(organizationInvitations.organizationId, orgIds));
        await db.delete(organizationMembers).where(inArray(organizationMembers.organizationId, orgIds));
        await db.delete(organizations).where(inArray(organizations.id, orgIds));
      }
      const actors = [...emails, ...userIds];
      if (actors.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.actor, actors));
      }
      if (userIds.length) {
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.userId, userIds));
      }
      if (workspaceIds.length) {
        await db.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
      }
      if (userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  it("setup: orgs, two draft agents, 12 workspaces, runs/installations/eval fixtures", async () => {
    userA = await makeUser("a");
    userB = await makeUser("b");
    orgA = await makeOrg(userA.cookie, "A");
    orgB = await makeOrg(userB.cookie, "B");

    for (const [slug, name] of [
      [bigSlug, "D10 Big Agent"],
      [smallSlug, "D10 Small Agent"],
    ] as const) {
      const created = await app.inject({
        method: "POST",
        url: `/dev/v1/organizations/${orgA}/agents`,
        payload: { slug, name, version: "0.1.0" },
        headers: H(userA.cookie),
      });
      expect(created.statusCode, created.body).toBe(201);
      agentSlugs.push(slug);
    }

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    for (let i = 0; i < 12; i += 1) {
      const [ws] = await db
        .insert(workspaces)
        .values({ name: `D10 Workspace ${i} ${stamp}`, ownerId: userA.id })
        .returning({ id: workspaces.id });
      if (!ws) throw new Error("workspace insert failed");
      await db
        .insert(workspaceMembers)
        .values({ workspaceId: ws.id, userId: userA.id, role: "owner" });
      workspaceIds.push(ws.id);
    }

    const bigId = await agentIdOf(bigSlug);
    const smallId = await agentIdOf(smallSlug);
    // Big agent: 9 completed + 3 failed across 12 distinct workspaces, cost 100 each.
    for (let i = 0; i < 12; i += 1) {
      await db.insert(runs).values({
        workspaceId: workspaceIds[i]!,
        agentId: bigId,
        task: `d10 big ${i}`,
        status: i < 9 ? "completed" : "failed",
        costMinor: 100,
        input: { agentSlug: bigSlug },
      });
    }
    // Small agent: 2 completed runs in 2 workspaces only.
    for (let i = 0; i < 2; i += 1) {
      await db.insert(runs).values({
        workspaceId: workspaceIds[i]!,
        agentId: smallId,
        task: `d10 small ${i}`,
        status: "completed",
        costMinor: 50,
        input: { agentSlug: smallSlug },
      });
    }
    await db.insert(installations).values([
      { workspaceId: workspaceIds[0]!, agentId: bigId },
      { workspaceId: workspaceIds[1]!, agentId: bigId },
    ]);
    await db.insert(evalResults).values({
      agentId: bigId,
      version: "0.1.0",
      suiteName: "d10-smoke",
      score: 8000,
      sampleSize: 5,
    });
  }, T);

  it("GET analytics: >=10 workspaces → metrics present with expected values; rollups persisted", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${bigSlug}/analytics`,
      headers: H(userA.cookie),
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as AgentAnalytics;
    expect(body.agentSlug).toBe(bigSlug);
    expect(body.window.hours).toBe(24);
    expect(body.window.computedAt).toBeTruthy();
    expect(body.suppressed).toBe(false);
    expect(body.suppressionReason).toBeNull();
    expect(body.metrics.runsTotal).toEqual({ value: 12, sampleSize: 12 });
    expect(body.metrics.runsCompleted).toEqual({ value: 9, sampleSize: 12 });
    expect(body.metrics.runsFailed).toEqual({ value: 3, sampleSize: 12 });
    expect(body.metrics.successRate).toEqual({ value: 7500, sampleSize: 12 });
    expect(body.metrics.costMinorTotal).toEqual({ value: 1200, sampleSize: 12 });
    expect(body.metrics.installations).toEqual({ value: 2, sampleSize: 2 });
    expect(body.metrics.evalScore).toEqual({ value: 8000, sampleSize: 5 });

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const bigId = await agentIdOf(bigSlug);
    const rows = await db
      .select({ metric: agentMetricRollups.metric })
      .from(agentMetricRollups)
      .where(eq(agentMetricRollups.agentId, bigId));
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((r) => r.metric)).size).toBe(7);
  }, T);

  it("export equality: JSON export == UI metrics; CSV carries the same values", async () => {
    const ui = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${bigSlug}/analytics`,
      headers: H(userA.cookie),
    });
    expect(ui.statusCode, ui.body).toBe(200);
    const uiBody = ui.json() as AgentAnalytics;

    const json = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${bigSlug}/analytics/export?format=json`,
      headers: H(userA.cookie),
    });
    expect(json.statusCode, json.body).toBe(200);
    expect(assertMetricEquality(uiBody, json.json() as AgentAnalytics)).toBe(true);

    const csv = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${bigSlug}/analytics/export?format=csv`,
      headers: H(userA.cookie),
    });
    expect(csv.statusCode, csv.body).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    const lines = csv.body.trim().split("\n");
    expect(lines[0]).toBe("metric,value,sample_size,computed_at");
    const byMetric = new Map<string, string[]>();
    for (const line of lines.slice(1)) {
      const parts = line.split(",");
      byMetric.set(parts[0]!, parts);
    }
    expect(byMetric.get("runs_total")?.[1]).toBe(String(uiBody.metrics.runsTotal.value));
    expect(byMetric.get("runs_total")?.[2]).toBe(String(uiBody.metrics.runsTotal.sampleSize));
    expect(byMetric.get("success_rate")?.[1]).toBe("7500");
    expect(byMetric.get("cost_minor_total")?.[1]).toBe("1200");
    expect(byMetric.get("installations")?.[1]).toBe("2");
    expect(byMetric.get("eval_score")?.[1]).toBe("8000");
    expect(byMetric.get("runs_total")?.[3]).toBeTruthy();
  }, T);

  it("<10 workspaces → suppressed: all values null (never 0) with reason", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${smallSlug}/analytics`,
      headers: H(userA.cookie),
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as AgentAnalytics;
    expect(body.suppressed).toBe(true);
    expect(body.suppressionReason).toBe("Too few workspaces to show");
    expect(body.suppression).toMatchObject({
      suppressed: true,
      reason: "Too few workspaces to show",
    });
    for (const m of Object.values(body.metrics)) expect(m.value).toBeNull();
    expect(body.metrics.runsTotal.sampleSize).toBe(2);
  }, T);

  it("POST rollup recomputes now; cross-org analytics and rollup → 404", async () => {
    const post = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/analytics/rollup`,
      payload: { agentSlug: bigSlug },
      headers: H(userA.cookie),
    });
    expect(post.statusCode, post.body).toBe(200);
    const postBody = post.json() as {
      computedAt: string;
      metrics: AgentAnalytics["metrics"];
      suppressed: boolean;
    };
    expect(postBody.computedAt).toBeTruthy();
    expect(postBody.suppressed).toBe(false);
    expect(postBody.metrics.runsTotal.value).toBe(12);
    expect(postBody.metrics.successRate.value).toBe(7500);

    const foreign = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${bigSlug}/analytics`,
      headers: H(userB.cookie),
    });
    expect(foreign.statusCode, foreign.body).toBe(404);
    expect(foreign.json()).toMatchObject({ code: "not_found" });

    const wrongOrg = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgB}/agents/${bigSlug}/analytics`,
      headers: H(userB.cookie),
    });
    expect(wrongOrg.statusCode, wrongOrg.body).toBe(404);

    const foreignPost = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgB}/analytics/rollup`,
      payload: { agentSlug: bigSlug },
      headers: H(userB.cookie),
    });
    expect(foreignPost.statusCode, foreignPost.body).toBe(404);
  }, T);
});
