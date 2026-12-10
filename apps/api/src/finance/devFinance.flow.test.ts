import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import type { AgentDetail } from "@agentstore/contracts";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agreementAcceptances,
  agents,
  agentVersions,
  auditEvents,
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
import { AGENT_SEEDS, buildManifest } from "../db/seed.js";
import { importPackage, transitionVersion } from "../catalog/service.js";
import { financeHolds, payouts, publisherStatements } from "./service.js";

/**
 * Developer Portal finance flows (D9) against the real database:
 * statement generate/finalize immutability, KYB-gated test-mode
 * payout (labelled, no real money), hold-blocked payout, earnings
 * derivation from completed production runs, clean reconciliation,
 * and cross-org 404s. Skipped when DATABASE_URL is unset. Requires
 * migration 0028.
 *
 * Parallel-safety: schema.ts/index.ts/catalog/service.ts are owned
 * by the coordinator, so the finance routes are registered on the
 * buildApp instance returned here (no index.ts edit):
 *   const app = buildApp(...); registerDevFinanceRoutes(app, { databaseUrl: url });
 * Users/sessions and the run workspace are inserted directly (the
 * signup rate limit + run rules) — same pattern as
 * devEvals/devPricing flow tests; orgs go through the real API and
 * the published agent is imported via the catalog service (seed
 * manifest with a unique publisher slug, claimed by org A after
 * import) and transitioned to published. Runs are inserted directly
 * with costMinor in the statement periods.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

// Fee math in this suite assumes the 30% default; isolate from env.
delete process.env.PLATFORM_FEE_BPS;

const IMPORT_ACTOR = `d9-test-cli-${Date.now()}`;

function monthPeriod(monthsAgo: number): { period: string; mid: Date } {
  const now = new Date();
  const mid = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, 15, 12, 0, 0));
  const period = `${mid.getUTCFullYear()}-${String(mid.getUTCMonth() + 1).padStart(2, "0")}`;
  return { period, mid };
}

describeDb("dev finance (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  // Routes registered centrally in index.ts (coordinator wiring).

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
  let workspaceA = "";
  let agentAId = "";
  const T = 60_000;

  const agentSlug = `d9-agent-${stamp}`;
  const publisherSlug = `d9-pub-${stamp}`;
  const agentVersion = "1.0.0";

  const p1 = monthPeriod(1); // gross 12500 -> fee 3750 -> net 8750
  const p2 = monthPeriod(2); // gross 1000 -> fee 300 -> net 700
  let statementP1Id = "";
  let statementP2Id = "";
  let payoutP1Id = "";

  const fin = (org: string, suffix = "") => `/dev/v1/organizations/${org}/finance${suffix}`;

  function nextEmail(tag: string): string {
    seq += 1;
    return `d9-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(tag: string): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({ email, name: `D9 ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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
      payload: { name: `D9 ${tag} Org ${stamp}`, countryRegion: "US" },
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
      .values({ name: `D9 ${tag} Workspace ${stamp}`, ownerId: user.id })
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
      name: "D9 Test Publisher",
      verified: false,
      bio: "",
    });
    m.slug = agentSlug;
    m.id = agentSlug;
    m.avatarSeed = agentSlug;
    m.version = agentVersion;
    m.versions = [
      { version: agentVersion, publishedAt: "2026-01-01T00:00:00.000Z", changelog: "Initial published version.", current: true },
    ];
    m.evalSuites = m.evalSuites.map((s) => ({ ...s, version: agentVersion }));
    return m;
  }

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        await db.delete(payouts).where(inArray(payouts.organizationId, orgIds));
        await db.delete(financeHolds).where(inArray(financeHolds.organizationId, orgIds));
        await db.delete(publisherStatements).where(inArray(publisherStatements.organizationId, orgIds));
      }
      if (workspaceIds.length) {
        await db.delete(runs).where(inArray(runs.workspaceId, workspaceIds));
      }
      if (agentSlugs.length) {
        const rows = await db.select({ id: agents.id }).from(agents).where(inArray(agents.slug, agentSlugs));
        const agentIds = rows.map((r) => r.id);
        if (agentIds.length) {
          await db.delete(runs).where(inArray(runs.agentId, agentIds));
          await db.delete(agentVersions).where(inArray(agentVersions.agentId, agentIds));
          await db.delete(agents).where(inArray(agents.id, agentIds));
        }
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

  it("setup: orgs, workspace, published agent claimed by org A, runs with costMinor", async () => {
    userA = await makeUser("a");
    userB = await makeUser("b");
    orgA = await makeOrg(userA.cookie, "A");
    orgB = await makeOrg(userB.cookie, "B");
    workspaceA = await makeWorkspace(userA, "A");

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const imported = await importPackage(db, publishedManifest(), { actor: IMPORT_ACTOR });
    expect(imported.status).toBe("imported");
    agentSlugs.push(agentSlug);
    await db
      .update(publishers)
      .set({ organizationId: orgA })
      .where(eq(publishers.slug, publisherSlug));
    const published = await transitionVersion(db, agentSlug, agentVersion, "published", IMPORT_ACTOR);
    expect(published.state).toBe("published");

    const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, agentSlug));
    agentAId = agentRows[0]?.id ?? "";
    expect(agentAId).toBeTruthy();

    const runRow = (over: Partial<typeof runs.$inferInsert>) => ({
      workspaceId: workspaceA,
      agentId: agentAId,
      task: "d9 finance run",
      status: "completed" as const,
      costMinor: 0,
      source: "production",
      startedAt: p1.mid,
      finishedAt: p1.mid,
      ...over,
    });
    await db.insert(runs).values([
      // P1 payable runs: 10000 + 2500 = 12500 gross.
      runRow({ costMinor: 10_000 }),
      runRow({ costMinor: 2_500 }),
      // Excluded: failed run in P1.
      runRow({ status: "failed", costMinor: 7_777 }),
      // Excluded: developer_test source in P1.
      runRow({ source: "developer_test", organizationId: orgA, costMinor: 8_888 }),
      // P2 payable run: 1000 gross.
      runRow({ costMinor: 1_000, startedAt: p2.mid, finishedAt: p2.mid }),
      // Excluded from P1/P2: out-of-period production run (current month).
      runRow({ costMinor: 424_242, startedAt: new Date(), finishedAt: new Date() }),
    ]);
  }, T);

  it("earnings derive gross/fee/net from completed production runs", async () => {
    const res = await app.inject({
      method: "GET",
      url: `${fin(orgA, "/earnings")}?periods=6`,
      headers: H(userA.cookie),
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      items: Array<{ period: string; grossMinor: number; feeMinor: number; netMinor: number }>;
    };
    const entry = body.items.find((i) => i.period === p1.period);
    expect(entry).toBeTruthy();
    expect(entry).toMatchObject({ grossMinor: 12_500, feeMinor: 3_750, netMinor: 8_750 });
  }, T);

  it("generate statement (draft, math snapshot); regenerate -> alreadyGenerated same id", async () => {
    const created = await app.inject({
      method: "POST",
      url: fin(orgA, "/statements"),
      payload: { period: p1.period },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const createdBody = created.json() as {
      id: string;
      period: string;
      currency: string;
      grossMinor: number;
      feeMinor: number;
      netMinor: number;
      status: string;
      alreadyGenerated: boolean;
      document: { feeBps: number; perAgent: Array<{ agentSlug: string; grossMinor: number; runs: number }> };
    };
    expect(createdBody).toMatchObject({
      period: p1.period,
      currency: "USD",
      grossMinor: 12_500,
      feeMinor: 3_750,
      netMinor: 8_750,
      status: "draft",
      alreadyGenerated: false,
    });
    expect(createdBody.document.feeBps).toBe(3000);
    expect(createdBody.document.perAgent).toEqual([
      expect.objectContaining({ agentSlug, grossMinor: 12_500, feeMinor: 3_750, netMinor: 8_750, runs: 2 }),
    ]);
    statementP1Id = createdBody.id;

    const again = await app.inject({
      method: "POST",
      url: fin(orgA, "/statements"),
      payload: { period: p1.period },
      headers: H(userA.cookie),
    });
    expect(again.statusCode, again.body).toBe(200);
    const againBody = again.json() as { id: string; alreadyGenerated: boolean };
    expect(againBody.id).toBe(statementP1Id);
    expect(againBody.alreadyGenerated).toBe(true);
  }, T);

  it("finalize -> finalized; regenerate and re-finalize both 409 statement_finalized", async () => {
    const finalized = await app.inject({
      method: "POST",
      url: fin(orgA, `/statements/${statementP1Id}/finalize`),
      headers: H(userA.cookie),
    });
    expect(finalized.statusCode, finalized.body).toBe(200);
    expect(finalized.json()).toMatchObject({ id: statementP1Id, status: "finalized" });
    expect((finalized.json() as { finalizedAt: string | null }).finalizedAt).toBeTruthy();

    const regen = await app.inject({
      method: "POST",
      url: fin(orgA, "/statements"),
      payload: { period: p1.period },
      headers: H(userA.cookie),
    });
    expect(regen.statusCode, regen.body).toBe(409);
    expect(regen.json()).toMatchObject({ code: "statement_finalized" });

    const refinalize = await app.inject({
      method: "POST",
      url: fin(orgA, `/statements/${statementP1Id}/finalize`),
      headers: H(userA.cookie),
    });
    expect(refinalize.statusCode, refinalize.body).toBe(409);
    expect(refinalize.json()).toMatchObject({ code: "statement_finalized" });
  }, T);

  it("KYB: payout blocked 409 kyb_not_verified while unverified; kyb-status honest not_configured", async () => {
    const kyb = await app.inject({
      method: "GET",
      url: fin(orgA, "/kyb-status"),
      headers: H(userA.cookie),
    });
    expect(kyb.statusCode, kyb.body).toBe(200);
    expect(kyb.json()).toMatchObject({
      verificationState: "unverified",
      configured: false,
      provider: "not_configured",
    });

    const payout = await app.inject({
      method: "POST",
      url: fin(orgA, "/payouts"),
      payload: { statementId: statementP1Id },
      headers: H(userA.cookie),
    });
    expect(payout.statusCode, payout.body).toBe(409);
    expect(payout.json()).toMatchObject({ code: "kyb_not_verified" });
  }, T);

  it("verified org: test-mode payout 201 paid labelled; second payout returns same row", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await db
      .update(organizations)
      .set({ verificationState: "verified" })
      .where(eq(organizations.id, orgA));

    const kyb = await app.inject({
      method: "GET",
      url: fin(orgA, "/kyb-status"),
      headers: H(userA.cookie),
    });
    expect(kyb.json()).toMatchObject({ verificationState: "verified", configured: false });

    const payout = await app.inject({
      method: "POST",
      url: fin(orgA, "/payouts"),
      payload: { statementId: statementP1Id },
      headers: H(userA.cookie),
    });
    expect(payout.statusCode, payout.body).toBe(201);
    const payoutBody = payout.json() as {
      id: string;
      statementId: string;
      amountMinor: number;
      currency: string;
      provider: string;
      providerLabel: string;
      status: string;
      providerRef: string | null;
      alreadyExists: boolean;
    };
    expect(payoutBody).toMatchObject({
      statementId: statementP1Id,
      amountMinor: 8_750,
      currency: "USD",
      provider: "test_mode",
      status: "paid",
      alreadyExists: false,
    });
    expect(payoutBody.providerLabel).toContain("no real money moved");
    expect(payoutBody.providerRef).toMatch(/^test_payout_/);
    payoutP1Id = payoutBody.id;

    const second = await app.inject({
      method: "POST",
      url: fin(orgA, "/payouts"),
      payload: { statementId: statementP1Id },
      headers: H(userA.cookie),
    });
    expect(second.statusCode, second.body).toBe(200);
    const secondBody = second.json() as { id: string; alreadyExists: boolean };
    expect(secondBody.id).toBe(payoutP1Id);
    expect(secondBody.alreadyExists).toBe(true);
  }, T);

  it("hold >= net blocks payout as held; releasing the hold works; reconciliation clean", async () => {
    const created = await app.inject({
      method: "POST",
      url: fin(orgA, "/statements"),
      payload: { period: p2.period },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toMatchObject({
      grossMinor: 1_000,
      feeMinor: 300,
      netMinor: 700,
      status: "draft",
    });
    statementP2Id = (created.json() as { id: string }).id;

    const finalized = await app.inject({
      method: "POST",
      url: fin(orgA, `/statements/${statementP2Id}/finalize`),
      headers: H(userA.cookie),
    });
    expect(finalized.statusCode, finalized.body).toBe(200);

    const hold = await app.inject({
      method: "POST",
      url: fin(orgA, "/holds"),
      payload: { amountMinor: 700, reason: "D9 test fraud hold" },
      headers: H(userA.cookie),
    });
    expect(hold.statusCode, hold.body).toBe(201);
    const holdBody = hold.json() as { id: string; amountMinor: number; active: boolean };
    expect(holdBody).toMatchObject({ amountMinor: 700, active: true });

    const heldPayout = await app.inject({
      method: "POST",
      url: fin(orgA, "/payouts"),
      payload: { statementId: statementP2Id },
      headers: H(userA.cookie),
    });
    expect(heldPayout.statusCode, heldPayout.body).toBe(201);
    expect(heldPayout.json()).toMatchObject({ statementId: statementP2Id, amountMinor: 700, status: "held" });

    const released = await app.inject({
      method: "DELETE",
      url: fin(orgA, `/holds/${holdBody.id}`),
      headers: H(userA.cookie),
    });
    expect(released.statusCode, released.body).toBe(200);
    expect(released.json()).toMatchObject({ released: true });

    const recon = await app.inject({
      method: "GET",
      url: fin(orgA, "/reconciliation"),
      headers: H(userA.cookie),
    });
    expect(recon.statusCode, recon.body).toBe(200);
    const reconBody = recon.json() as { balanced: boolean; breaks: string[]; checkedAt: string };
    expect(reconBody.balanced).toBe(true);
    expect(reconBody.breaks).toEqual([]);
    expect(reconBody.checkedAt).toBeTruthy();
  }, T);

  it("cross-org: org B cannot read org A statement or earnings (404, no existence leak)", async () => {
    const foreignStatement = await app.inject({
      method: "GET",
      url: fin(orgA, `/statements/${statementP1Id}`),
      headers: H(userB.cookie),
    });
    expect(foreignStatement.statusCode, foreignStatement.body).toBe(404);

    const foreignEarnings = await app.inject({
      method: "GET",
      url: fin(orgA, "/earnings"),
      headers: H(userB.cookie),
    });
    expect(foreignEarnings.statusCode, foreignEarnings.body).toBe(404);

    const ownList = await app.inject({
      method: "GET",
      url: fin(orgB, "/statements"),
      headers: H(userB.cookie),
    });
    expect(ownList.statusCode, ownList.body).toBe(200);
    const ownItems = (ownList.json() as { items: Array<{ id: string }> }).items;
    expect(ownItems.some((i) => i.id === statementP1Id)).toBe(false);

    const unauthenticated = await app.inject({ method: "GET", url: fin(orgA, "/statements") });
    expect(unauthenticated.statusCode).toBe(401);
  }, T);
});
