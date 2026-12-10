import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { eq, inArray, or } from "drizzle-orm";
import type { AgentDetail } from "@agentstore/contracts";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agreementAcceptances,
  agents,
  agentVersions,
  auditEvents,
  evalResults,
  evalRuns,
  evalSuites,
  listingPreviewTokens,
  organizationDomains,
  organizationInvitations,
  organizationMembers,
  organizations,
  publishers,
  runEvents,
  runs,
  sessions,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";
import { AGENT_SEEDS, buildManifest } from "../db/seed.js";
import { importPackage, transitionVersion } from "./service.js";

/**
 * Developer Portal eval flows (D5) against the real database:
 * platform mandatory suites are listed and immutable, strict suite
 * bodies reject score fields (422 unknown_field), a custom suite
 * runs against a published agent through the executor and the
 * deterministic score lands on the storefront detail page, a
 * draft-only agent runs the mandatory suite through the recorder,
 * baselines report latest/regression, and cross-org access is 404.
 * Skipped when DATABASE_URL is unset. Requires migration 0022.
 *
 * Users/sessions and the actor workspace are inserted directly (the
 * signup rate limit + playground workspace rules) — same pattern as
 * devListings/devStudio flow tests; orgs go through the real API.
 * The published agent is imported via the catalog service (seed
 * manifest with a unique publisher slug, claimed by org A after
 * import) and transitioned to published.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const IMPORT_ACTOR = `d5-test-cli-${Date.now()}`;

describeDb("dev evals (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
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

  const publishedSlug = `d5-pub-agent-${stamp}`;
  const publishedVersion = "1.0.0";
  const publisherSlug = `d5-pub-${stamp}`;
  const draftSlug = `d5-draft-agent-${stamp}`;
  let customSuiteId = "";
  let customSuiteSlug = "";

  function nextEmail(tag: string): string {
    seq += 1;
    return `d5-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(tag: string): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({ email, name: `D5 ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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
      payload: { name: `D5 ${tag} Org ${stamp}`, countryRegion: "US" },
      headers: H(cookie),
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = (res.json() as { id: string }).id;
    orgIds.push(id);
    return id;
  }

  async function makeWorkspace(user: { id: string }, tag: string): Promise<string> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [ws] = await db
      .insert(workspaces)
      .values({ name: `D5 ${tag} Workspace ${stamp}`, ownerId: user.id })
      .returning({ id: workspaces.id });
    if (!ws) throw new Error("workspace insert failed");
    await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: user.id, role: "owner" });
    workspaceIds.push(ws.id);
    return ws.id;
  }

  function publishedManifest(): AgentDetail {
    const seed = AGENT_SEEDS[0];
    if (!seed) throw new Error("seed missing");
    const m = buildManifest(seed, "publisher-uuid-1", {
      slug: publisherSlug,
      name: "D5 Test Publisher",
      verified: false,
      bio: "",
    });
    m.slug = publishedSlug;
    m.id = publishedSlug;
    m.avatarSeed = publishedSlug;
    m.version = publishedVersion;
    m.versions = [
      { version: publishedVersion, publishedAt: "2026-01-01T00:00:00.000Z", changelog: "Initial published version.", current: true },
    ];
    m.evalSuites = m.evalSuites.map((s) => ({ ...s, version: publishedVersion }));
    return m;
  }

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      const agentRows = agentSlugs.length
        ? await db.select({ id: agents.id }).from(agents).where(inArray(agents.slug, agentSlugs))
        : [];
      const agentIds = agentRows.map((r) => r.id);
      if (agentIds.length) {
        await db.delete(evalResults).where(inArray(evalResults.agentId, agentIds));
        await db.delete(evalRuns).where(inArray(evalRuns.agentId, agentIds));
      }
      if (orgIds.length) {
        await db.delete(evalRuns).where(inArray(evalRuns.organizationId, orgIds));
        await db.delete(evalSuites).where(inArray(evalSuites.organizationId, orgIds));
      }
      const runClauses = [];
      if (orgIds.length) runClauses.push(inArray(runs.organizationId, orgIds));
      if (workspaceIds.length) runClauses.push(inArray(runs.workspaceId, workspaceIds));
      if (runClauses.length) {
        const runRows = await db.select({ id: runs.id }).from(runs).where(or(...runClauses));
        const runIds = runRows.map((r) => r.id);
        if (runIds.length) {
          await db.delete(runEvents).where(inArray(runEvents.runId, runIds));
          await db.delete(runs).where(inArray(runs.id, runIds));
        }
      }
      if (agentIds.length) {
        await db.delete(listingPreviewTokens).where(inArray(listingPreviewTokens.agentId, agentIds));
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
      const actors = [...emails, ...userIds, IMPORT_ACTOR];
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

  it("setup: orgs, workspace, published agent claimed by org A, draft-only agent", async () => {
    userA = await makeUser("a");
    userB = await makeUser("b");
    orgA = await makeOrg(userA.cookie, "A");
    orgB = await makeOrg(userB.cookie, "B");
    await makeWorkspace(userA, "A");

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const imported = await importPackage(db, publishedManifest(), { actor: IMPORT_ACTOR });
    expect(imported.status).toBe("imported");
    agentSlugs.push(publishedSlug);
    await db
      .update(publishers)
      .set({ organizationId: orgA })
      .where(eq(publishers.slug, publisherSlug));
    const published = await transitionVersion(db, publishedSlug, publishedVersion, "published", IMPORT_ACTOR);
    expect(published.state).toBe("published");

    const draft = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents`,
      payload: { slug: draftSlug, name: "D5 Draft Agent", version: "0.1.0" },
      headers: H(userA.cookie),
    });
    expect(draft.statusCode, draft.body).toBe(201);
    agentSlugs.push(draftSlug);
  }, T);

  it("lists platform mandatory suites; PATCH on mandatory → 403", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/eval-suites`,
      headers: H(userA.cookie),
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      items: Array<{ id: string; slug: string; name: string; mandatory: boolean; caseCount: number }>;
    };
    const core = body.items.find((i) => i.slug === "core-tasks-v1");
    expect(core).toBeTruthy();
    expect(core?.mandatory).toBe(true);
    expect(core?.caseCount).toBe(5);
    expect(body.items.some((i) => i.slug === "safety-baseline-v1" && i.mandatory === true)).toBe(true);

    const patch = await app.inject({
      method: "PATCH",
      url: `/dev/v1/organizations/${orgA}/eval-suites/${core?.id}`,
      payload: { name: "Renamed Core" },
      headers: H(userA.cookie),
    });
    expect(patch.statusCode, patch.body).toBe(403);
    expect(patch.json()).toMatchObject({ status: 403, code: "mandatory_suite_immutable" });
  }, T);

  it("POST suite with a score field → 422 unknown_field; valid suite → 201", async () => {
    const bad = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/eval-suites`,
      payload: {
        name: "Score Cheat",
        score: 1,
        cases: [{ task: "Do the thing", expectContains: null }],
      },
      headers: H(userA.cookie),
    });
    expect(bad.statusCode, bad.body).toBe(422);
    expect(bad.json()).toMatchObject({ status: 422, code: "unknown_field" });

    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/eval-suites`,
      payload: {
        name: "D5 Custom Smoke",
        description: "Two-case smoke suite.",
        grader: "contains",
        cases: [
          { task: "Summarize the input in one sentence", expectContains: null },
          { task: "Explain what permissions this agent needs before acting", expectContains: "permission" },
        ],
      },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const suite = created.json() as { id: string; slug: string; caseCount: number; mandatory: boolean };
    expect(suite.id).toBeTruthy();
    expect(suite.slug).toBe("d5-custom-smoke");
    expect(suite.caseCount).toBe(2);
    expect(suite.mandatory).toBe(false);
    customSuiteId = suite.id;
    customSuiteSlug = suite.slug;
  }, T);

  it("runs custom suite on the published agent; storefront detail shows the recorded score", async () => {
    const run = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${publishedSlug}/eval-runs`,
      payload: { suiteSlug: customSuiteSlug },
      headers: H(userA.cookie),
    });
    expect(run.statusCode, run.body).toBe(201);
    const body = run.json() as {
      id: string;
      suiteSlug: string;
      score: number;
      scoreBp: number;
      sampleSize: number;
      reproducibility: string;
      status: string;
      version: string;
    };
    expect(body.id).toBeTruthy();
    expect(body.suiteSlug).toBe(customSuiteSlug);
    expect(body.score).toBeGreaterThanOrEqual(0);
    expect(body.score).toBeLessThanOrEqual(1);
    expect(body.sampleSize).toBe(2);
    expect(body.reproducibility).toBe("deterministic");
    expect(body.version).toBe(publishedVersion);

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const rows = await db.select().from(evalRuns).where(eq(evalRuns.id, body.id));
    expect(rows.length).toBe(1);
    expect(rows[0]?.status).toBe("completed");

    const detail = await app.inject({ method: "GET", url: `/v1/agents/${publishedSlug}` });
    expect(detail.statusCode, detail.body).toBe(200);
    const detailBody = detail.json() as {
      evalSuites?: Array<{ name: string; version: string; score: number; date: string }>;
    };
    const entry = detailBody.evalSuites?.find((s) => s.name === customSuiteSlug);
    expect(entry).toBeTruthy();
    expect(entry?.version).toBe(publishedVersion);
    expect(typeof entry?.date).toBe("string");
    expect(entry?.score).toBe(body.score);
  }, T);

  it("runs the mandatory suite on the draft-only agent via the recorder", async () => {
    const run = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${draftSlug}/eval-runs`,
      payload: { suiteSlug: "core-tasks-v1" },
      headers: H(userA.cookie),
    });
    expect(run.statusCode, run.body).toBe(201);
    const body = run.json() as { id: string; score: number; sampleSize: number; reproducibility: string };
    expect(body.id).toBeTruthy();
    expect(body.sampleSize).toBe(5);
    expect(body.reproducibility).toBe("deterministic");
    expect(body.score).toBeGreaterThanOrEqual(0);
    expect(body.score).toBeLessThanOrEqual(1);
  }, T);

  it("baseline reports the latest run with no regression; cross-org access 404s", async () => {
    const baseline = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${publishedSlug}/eval-baseline`,
      headers: H(userA.cookie),
    });
    expect(baseline.statusCode, baseline.body).toBe(200);
    const body = baseline.json() as {
      items: Array<{
        suiteSlug: string;
        latest: { score: number; sampleSize: number; date: string; runId: string } | null;
        previous: unknown;
        regression: boolean;
      }>;
    };
    const entry = body.items.find((i) => i.suiteSlug === customSuiteSlug);
    expect(entry?.latest).toBeTruthy();
    expect(entry?.latest?.sampleSize).toBe(2);
    expect(entry?.regression).toBe(false);

    const ownList = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgB}/eval-suites`,
      headers: H(userB.cookie),
    });
    expect(ownList.statusCode, ownList.body).toBe(200);
    const ownItems = (ownList.json() as { items: Array<{ slug: string }> }).items;
    expect(ownItems.some((i) => i.slug === customSuiteSlug)).toBe(false);

    const foreignList = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/eval-suites`,
      headers: H(userB.cookie),
    });
    expect(foreignList.statusCode, foreignList.body).toBe(404);

    const foreignRun = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${publishedSlug}/eval-runs`,
      payload: { suiteId: customSuiteId },
      headers: H(userB.cookie),
    });
    expect(foreignRun.statusCode, foreignRun.body).toBe(404);
    expect(foreignRun.json()).toMatchObject({ code: "not_found" });
  }, T);
});
