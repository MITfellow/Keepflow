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
import { financeDisputes, financeHolds, payouts, publisherStatements } from "./service.js";

/**
 * Developer Portal finance disputes (D9 completion) against the real
 * database: refund dispute open/resolve with a labelled test-mode
 * reversal, double-resolve 409, payout-failure simulation via
 * FINANCE_TEST_FAIL_PAYOUTS=1 (failed payout row + auto-opened
 * payout_failure dispute), cross-org 404s, and readonly 403 on open.
 * Skipped when DATABASE_URL is unset. Requires migrations 0028 and
 * 0031.
 *
 * Routes are already wired centrally in index.ts (buildApp), so this
 * suite registers nothing extra. Setup helpers mirror
 * devFinance.flow.test.ts: users/sessions and the run workspace are
 * inserted directly, orgs go through the real API, and the published
 * agent is imported via the catalog service and claimed by org A.
 * Statement/payouts are driven through the real finance routes.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const savedFeeBps = process.env.PLATFORM_FEE_BPS;
const savedFailPayouts = process.env.FINANCE_TEST_FAIL_PAYOUTS;
// Fee math assumes the 30% default; the failure simulation stays off
// until the payout-failure test turns it on explicitly.
delete process.env.PLATFORM_FEE_BPS;
delete process.env.FINANCE_TEST_FAIL_PAYOUTS;

const IMPORT_ACTOR = `d9d-test-cli-${Date.now()}`;

function monthPeriod(monthsAgo: number): { period: string; mid: Date } {
  const now = new Date();
  const mid = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, 15, 12, 0, 0));
  const period = `${mid.getUTCFullYear()}-${String(mid.getUTCMonth() + 1).padStart(2, "0")}`;
  return { period, mid };
}

describeDb("dev finance disputes (live DB)", () => {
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
  let userR = { id: "", cookie: "" };
  let orgA = "";
  let orgB = "";
  let workspaceA = "";
  let agentAId = "";
  const T = 60_000;

  const agentSlug = `d9d-agent-${stamp}`;
  const publisherSlug = `d9d-pub-${stamp}`;
  const agentVersion = "1.0.0";

  const p1 = monthPeriod(1); // gross 12500 -> net 8750 (paid payout)
  const p2 = monthPeriod(2); // gross 1000 -> net 700 (failed payout)
  let statementP1Id = "";
  let payoutP1Id = "";
  let statementP2Id = "";
  let refundDisputeId = "";
  let crossDisputeId = "";

  const fin = (org: string, suffix = "") => `/dev/v1/organizations/${org}/finance${suffix}`;
  const H = (cookie: string) => ({ cookie });

  function nextEmail(tag: string): string {
    seq += 1;
    return `d9d-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(tag: string): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({ email, name: `D9D ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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

  async function makeOrg(cookie: string, tag: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: `D9D ${tag} Org ${stamp}`, countryRegion: "US" },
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
      .values({ name: `D9D ${tag} Workspace ${stamp}`, ownerId: user.id })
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
      name: "D9D Test Publisher",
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
    if (savedFeeBps === undefined) delete process.env.PLATFORM_FEE_BPS;
    else process.env.PLATFORM_FEE_BPS = savedFeeBps;
    if (savedFailPayouts === undefined) delete process.env.FINANCE_TEST_FAIL_PAYOUTS;
    else process.env.FINANCE_TEST_FAIL_PAYOUTS = savedFailPayouts;
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        await db.delete(financeDisputes).where(inArray(financeDisputes.organizationId, orgIds));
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

  it("setup: orgs, readonly member, verified org A, published agent, runs", async () => {
    userA = await makeUser("a");
    userB = await makeUser("b");
    userR = await makeUser("r");
    orgA = await makeOrg(userA.cookie, "A");
    orgB = await makeOrg(userB.cookie, "B");
    workspaceA = await makeWorkspace(userA, "A");

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await db.insert(organizationMembers).values({ organizationId: orgA, userId: userR.id, role: "readonly" });
    await db.update(organizations).set({ verificationState: "verified" }).where(eq(organizations.id, orgA));

    const imported = await importPackage(db, publishedManifest(), { actor: IMPORT_ACTOR });
    expect(imported.status).toBe("imported");
    agentSlugs.push(agentSlug);
    await db.update(publishers).set({ organizationId: orgA }).where(eq(publishers.slug, publisherSlug));
    const published = await transitionVersion(db, agentSlug, agentVersion, "published", IMPORT_ACTOR);
    expect(published.state).toBe("published");

    const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, agentSlug));
    agentAId = agentRows[0]?.id ?? "";
    expect(agentAId).toBeTruthy();

    const runRow = (over: Partial<typeof runs.$inferInsert>) => ({
      workspaceId: workspaceA,
      agentId: agentAId,
      task: "d9d dispute run",
      status: "completed" as const,
      costMinor: 0,
      source: "production",
      startedAt: p1.mid,
      finishedAt: p1.mid,
      ...over,
    });
    await db.insert(runs).values([
      runRow({ costMinor: 10_000 }),
      runRow({ costMinor: 2_500 }),
      runRow({ costMinor: 1_000, startedAt: p2.mid, finishedAt: p2.mid }),
    ]);
  }, T);

  it("statement finalized + test-mode payout paid", async () => {
    const created = await app.inject({
      method: "POST",
      url: fin(orgA, "/statements"),
      payload: { period: p1.period },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    statementP1Id = (created.json() as { id: string }).id;

    const finalized = await app.inject({
      method: "POST",
      url: fin(orgA, `/statements/${statementP1Id}/finalize`),
      headers: H(userA.cookie),
    });
    expect(finalized.statusCode, finalized.body).toBe(200);

    const payout = await app.inject({
      method: "POST",
      url: fin(orgA, "/payouts"),
      payload: { statementId: statementP1Id },
      headers: H(userA.cookie),
    });
    expect(payout.statusCode, payout.body).toBe(201);
    const payoutBody = payout.json() as { id: string; status: string; amountMinor: number };
    expect(payoutBody).toMatchObject({ status: "paid", amountMinor: 8_750 });
    payoutP1Id = payoutBody.id;
  }, T);

  it("open refund dispute -> 201 open; list shows it (member)", async () => {
    const opened = await app.inject({
      method: "POST",
      url: fin(orgA, "/disputes"),
      payload: {
        kind: "refund",
        amountMinor: 1_000,
        currency: "USD",
        statementId: statementP1Id,
        payoutId: payoutP1Id,
        reason: "Customer refund requested",
      },
      headers: H(userA.cookie),
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const body = opened.json() as {
      id: string;
      kind: string;
      status: string;
      amountMinor: number;
      reversalTxId: string | null;
      statementId: string;
      payoutId: string;
    };
    expect(body).toMatchObject({
      kind: "refund",
      status: "open",
      amountMinor: 1_000,
      reversalTxId: null,
      statementId: statementP1Id,
      payoutId: payoutP1Id,
    });
    refundDisputeId = body.id;

    const listed = await app.inject({
      method: "GET",
      url: fin(orgA, "/disputes"),
      headers: H(userR.cookie),
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const items = (listed.json() as { items: Array<{ id: string }> }).items;
    expect(items.some((i) => i.id === refundDisputeId)).toBe(true);
  }, T);

  it("resolve refund dispute -> resolved + test-mode reversal_tx_id; double-resolve -> 409 dispute_closed", async () => {
    const resolved = await app.inject({
      method: "POST",
      url: fin(orgA, `/disputes/${refundDisputeId}/resolve`),
      payload: { outcome: "resolved" },
      headers: H(userA.cookie),
    });
    expect(resolved.statusCode, resolved.body).toBe(200);
    const body = resolved.json() as {
      status: string;
      reversalTxId: string | null;
      resolutionNote: string;
      resolvedAt: string | null;
    };
    expect(body.status).toBe("resolved");
    expect(body.reversalTxId).toMatch(/^test_reversal_[0-9a-f]+$/);
    expect(body.resolutionNote).toContain("Test-mode reversal recorded (no real money moved)");
    expect(body.resolvedAt).toBeTruthy();

    const again = await app.inject({
      method: "POST",
      url: fin(orgA, `/disputes/${refundDisputeId}/resolve`),
      payload: { outcome: "resolved" },
      headers: H(userA.cookie),
    });
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json()).toMatchObject({ code: "dispute_closed" });
  }, T);

  it("payout failure: FINANCE_TEST_FAIL_PAYOUTS=1 -> failed payout + auto-opened payout_failure dispute", async () => {
    const created = await app.inject({
      method: "POST",
      url: fin(orgA, "/statements"),
      payload: { period: p2.period },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    statementP2Id = (created.json() as { id: string }).id;
    const finalized = await app.inject({
      method: "POST",
      url: fin(orgA, `/statements/${statementP2Id}/finalize`),
      headers: H(userA.cookie),
    });
    expect(finalized.statusCode, finalized.body).toBe(200);

    process.env.FINANCE_TEST_FAIL_PAYOUTS = "1";
    let payoutRes;
    try {
      payoutRes = await app.inject({
        method: "POST",
        url: fin(orgA, "/payouts"),
        payload: { statementId: statementP2Id },
        headers: H(userA.cookie),
      });
    } finally {
      delete process.env.FINANCE_TEST_FAIL_PAYOUTS;
    }
    expect(payoutRes.statusCode, payoutRes.body).toBe(201);
    const payoutBody = payoutRes.json() as {
      id: string;
      status: string;
      amountMinor: number;
      failureReason: string | null;
    };
    expect(payoutBody).toMatchObject({ status: "failed", amountMinor: 700 });
    expect(payoutBody.failureReason).toContain("Simulated payout failure");

    const listed = await app.inject({
      method: "GET",
      url: fin(orgA, "/disputes"),
      headers: H(userA.cookie),
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const items = (
      listed.json() as {
        items: Array<{ id: string; kind: string; status: string; payoutId: string | null; statementId: string | null }>;
      }
    ).items;
    const auto = items.find((i) => i.kind === "payout_failure");
    expect(auto).toBeTruthy();
    expect(auto).toMatchObject({ status: "open", payoutId: payoutBody.id, statementId: statementP2Id });
  }, T);

  it("cross-org: resolve under foreign org and under own org for foreign dispute both 404; foreign statement open 404", async () => {
    const opened = await app.inject({
      method: "POST",
      url: fin(orgA, "/disputes"),
      payload: { kind: "chargeback", amountMinor: 500, currency: "USD", statementId: statementP1Id },
      headers: H(userA.cookie),
    });
    expect(opened.statusCode, opened.body).toBe(201);
    crossDisputeId = (opened.json() as { id: string }).id;

    const foreignUrl = await app.inject({
      method: "POST",
      url: fin(orgA, `/disputes/${crossDisputeId}/resolve`),
      payload: { outcome: "resolved" },
      headers: H(userB.cookie),
    });
    expect(foreignUrl.statusCode, foreignUrl.body).toBe(404);

    const foreignOrg = await app.inject({
      method: "POST",
      url: fin(orgB, `/disputes/${crossDisputeId}/resolve`),
      payload: { outcome: "resolved" },
      headers: H(userB.cookie),
    });
    expect(foreignOrg.statusCode, foreignOrg.body).toBe(404);

    const foreignStatement = await app.inject({
      method: "POST",
      url: fin(orgB, "/disputes"),
      payload: { kind: "refund", amountMinor: 100, currency: "USD", statementId: statementP1Id },
      headers: H(userB.cookie),
    });
    expect(foreignStatement.statusCode, foreignStatement.body).toBe(404);

    const listed = await app.inject({
      method: "GET",
      url: fin(orgA, "/disputes"),
      headers: H(userA.cookie),
    });
    const items = (listed.json() as { items: Array<{ id: string; status: string }> }).items;
    expect(items.find((i) => i.id === crossDisputeId)?.status).toBe("open");
  }, T);

  it("readonly member cannot open a dispute (403)", async () => {
    const res = await app.inject({
      method: "POST",
      url: fin(orgA, "/disputes"),
      payload: { kind: "refund", amountMinor: 100, currency: "USD" },
      headers: H(userR.cookie),
    });
    expect(res.statusCode, res.body).toBe(403);
  }, T);
});
