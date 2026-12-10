import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agents,
  agentVersions,
  agreementAcceptances,
  auditEvents,
  organizationDomains,
  organizationInvitations,
  organizationMembers,
  organizations,
  publishers,
  sessions,
  users,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";
import { registerDevPricingRoutes } from "../routes/devPricing.js";
import { currentPlan, pricingPlans, promoCodes, promoRedemptions } from "./pricing.js";

/**
 * Developer Portal pricing flows (D8) against the real database:
 * plan coherence (free-with-amount, paid-without-currency), the
 * 7-day price-increase notice, current-vs-future effective plans,
 * promo create/redeem/replay/exhaustion, cross-org 404s, and
 * readonly 403s. Skipped when DATABASE_URL is unset. Requires
 * migration 0024.
 *
 * Parallel-safety: schema.ts/index.ts/catalog/service.ts are owned
 * by another agent right now, so the pricing routes are registered
 * on the buildApp instance returned here (no index.ts edit):
 *   const app = buildApp(...); registerDevPricingRoutes(app, { databaseUrl: url });
 * Users are inserted directly (DB session rows) so the suite does
 * not trip the per-IP signup rate limit — same pattern as
 * devStudio.flow.test.ts; each owner then creates their org through
 * the real /dev/v1 API.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("dev pricing (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  registerDevPricingRoutes(app, { databaseUrl: url });

  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  const agentSlugs: string[] = [];

  let userA = { id: "", cookie: "" };
  let userB = { id: "", cookie: "" };
  let userR = { id: "", cookie: "" };
  let orgA = "";
  let orgB = "";
  const T = 60_000;

  const slug = `d8-agent-${stamp}`;
  const workspaceId = `ws-d8-${stamp}`;
  let agentId = "";
  let promoCode = "";

  function nextEmail(tag: string): string {
    seq += 1;
    return `d8-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(tag: string): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({ email, name: `D8 ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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
      payload: { name: `D8 ${tag} Org ${stamp}`, countryRegion: "US" },
      headers: H(cookie),
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = (res.json() as { id: string }).id;
    orgIds.push(id);
    return id;
  }

  const pricingUrl = (org: string, s: string = slug) => `/dev/v1/organizations/${org}/agents/${s}/pricing`;
  const promosUrl = (org: string) => `/dev/v1/organizations/${org}/promo-codes`;

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        const promoRows = await db.select({ id: promoCodes.id }).from(promoCodes).where(inArray(promoCodes.organizationId, orgIds));
        const promoIds = promoRows.map((r) => r.id);
        if (promoIds.length) {
          await db.delete(promoRedemptions).where(inArray(promoRedemptions.promoId, promoIds));
        }
        await db.delete(promoCodes).where(inArray(promoCodes.organizationId, orgIds));
        await db.delete(pricingPlans).where(inArray(pricingPlans.organizationId, orgIds));
      }
      if (agentSlugs.length) {
        const rows = await db.select({ id: agents.id }).from(agents).where(inArray(agents.slug, agentSlugs));
        const agentIds = rows.map((r) => r.id);
        if (agentIds.length) {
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
      const actors = [...emails, ...userIds];
      if (actors.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.actor, actors));
      }
      if (userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  it("setup: users, orgs, readonly member, and a draft agent", async () => {
    userA = await makeUser("a");
    userB = await makeUser("b");
    userR = await makeUser("r");
    orgA = await makeOrg(userA.cookie, "A");
    orgB = await makeOrg(userB.cookie, "B");

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await db.insert(organizationMembers).values({ organizationId: orgA, userId: userR.id, role: "readonly" });

    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents`,
      payload: { slug, name: "D8 Pricing Agent", tagline: "Pricing draft", version: "0.1.0" },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    agentSlugs.push(slug);

    const unauthenticated = await app.inject({ method: "GET", url: pricingUrl(orgA) });
    expect(unauthenticated.statusCode).toBe(401);
  }, T);

  it("coherence: free-with-amount, paid-without-amount/currency, bad currency -> 422 codes", async () => {
    const freeWithAmount = await app.inject({
      method: "POST",
      url: pricingUrl(orgA),
      payload: { model: "free", amountMinor: 500, currency: "USD", displayText: "$5" },
      headers: H(userA.cookie),
    });
    expect(freeWithAmount.statusCode, freeWithAmount.body).toBe(422);
    expect(freeWithAmount.json()).toMatchObject({ code: "pricing_free_with_amount" });

    const paidNoCurrency = await app.inject({
      method: "POST",
      url: pricingUrl(orgA),
      payload: { model: "per_run", amountMinor: 1000, displayText: "$10 per run" },
      headers: H(userA.cookie),
    });
    expect(paidNoCurrency.statusCode, paidNoCurrency.body).toBe(422);
    expect(paidNoCurrency.json()).toMatchObject({ code: "pricing_currency_required" });

    const paidNoAmount = await app.inject({
      method: "POST",
      url: pricingUrl(orgA),
      payload: { model: "subscription", currency: "USD", displayText: "$10/mo" },
      headers: H(userA.cookie),
    });
    expect(paidNoAmount.statusCode, paidNoAmount.body).toBe(422);
    expect(paidNoAmount.json()).toMatchObject({ code: "pricing_amount_required" });

    const badCurrency = await app.inject({
      method: "POST",
      url: pricingUrl(orgA),
      payload: { model: "per_run", amountMinor: 1000, currency: "usd", displayText: "$10 per run" },
      headers: H(userA.cookie),
    });
    expect(badCurrency.statusCode, badCurrency.body).toBe(422);
    expect(badCurrency.json()).toMatchObject({ code: "pricing_currency_invalid" });
  }, T);

  it("initial paid plan is immediate; increase <7d rejected, >=7d scheduled but not yet current", async () => {
    const initial = await app.inject({
      method: "POST",
      url: pricingUrl(orgA),
      payload: { model: "per_run", amountMinor: 1000, currency: "USD", displayText: "$10 per run", trialRunCount: 3 },
      headers: H(userA.cookie),
    });
    expect(initial.statusCode, initial.body).toBe(201);
    const initialBody = initial.json() as { id: string; agentId: string; amountMinor: number; currency: string };
    agentId = initialBody.agentId;
    expect(agentId).toBeTruthy();
    expect(initialBody.amountMinor).toBe(1000);

    const soon = await app.inject({
      method: "POST",
      url: pricingUrl(orgA),
      payload: {
        model: "per_run",
        amountMinor: 1500,
        currency: "USD",
        displayText: "$15 per run",
        effectiveAt: new Date(Date.now() + 1 * 24 * 60 * 60 * 1000).toISOString(),
      },
      headers: H(userA.cookie),
    });
    expect(soon.statusCode, soon.body).toBe(422);
    expect(soon.json()).toMatchObject({ code: "price_notice_required" });

    const later = await app.inject({
      method: "POST",
      url: pricingUrl(orgA),
      payload: {
        model: "per_run",
        amountMinor: 1500,
        currency: "USD",
        displayText: "$15 per run",
        effectiveAt: new Date(Date.now() + 8 * 24 * 60 * 60 * 1000).toISOString(),
      },
      headers: H(userA.cookie),
    });
    expect(later.statusCode, later.body).toBe(201);

    const list = await app.inject({ method: "GET", url: pricingUrl(orgA), headers: H(userA.cookie) });
    expect(list.statusCode, list.body).toBe(200);
    const listBody = list.json() as {
      plans: Array<{ amountMinor: number | null }>;
      current: { amountMinor: number | null } | null;
    };
    expect(listBody.plans).toHaveLength(2);
    expect(listBody.current?.amountMinor).toBe(1000);

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const future = await currentPlan(db, agentId, new Date(Date.now() + 9 * 24 * 60 * 60 * 1000));
    expect(future?.amountMinor).toBe(1500);
    const nowPlan = await currentPlan(db, agentId);
    expect(nowPlan?.amountMinor).toBe(1000);
  }, T);

  it("decrease is allowed immediately and becomes current", async () => {
    const decrease = await app.inject({
      method: "POST",
      url: pricingUrl(orgA),
      payload: { model: "per_run", amountMinor: 800, currency: "USD", displayText: "$8 per run" },
      headers: H(userA.cookie),
    });
    expect(decrease.statusCode, decrease.body).toBe(201);

    const list = await app.inject({ method: "GET", url: pricingUrl(orgA), headers: H(userA.cookie) });
    expect(list.statusCode, list.body).toBe(200);
    const listBody = list.json() as { current: { amountMinor: number | null } | null };
    expect(listBody.current?.amountMinor).toBe(800);
  }, T);

  it("promo create shows the code once; redeem applies percent math and replays idempotently", async () => {
    promoCode = `D8SAVE25-${stamp}`;
    const created = await app.inject({
      method: "POST",
      url: promosUrl(orgA),
      payload: { code: promoCode, kind: "percent_off", value: 25 },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const createdBody = created.json() as { id: string; code: string; redeemedCount: number };
    expect(createdBody.code).toBe(promoCode);
    expect(Object.keys(createdBody)).not.toContain("codeHash");

    const list = await app.inject({ method: "GET", url: promosUrl(orgA), headers: H(userA.cookie) });
    expect(list.statusCode, list.body).toBe(200);
    const items = (list.json() as { items: Array<Record<string, unknown>> }).items;
    const mine = items.find((i) => i["id"] === createdBody.id);
    expect(mine?.["kind"]).toBe("percent_off");
    expect(mine?.["redeemedCount"]).toBe(0);
    expect(Object.keys(mine ?? {})).not.toContain("code");
    expect(Object.keys(mine ?? {})).not.toContain("codeHash");

    const redeem = await app.inject({
      method: "POST",
      url: `${promosUrl(orgA)}/redeem`,
      payload: { code: promoCode, workspaceId, baseAmountMinor: 1000 },
      headers: H(userA.cookie),
    });
    expect(redeem.statusCode, redeem.body).toBe(200);
    expect(redeem.json()).toMatchObject({ applied: true, alreadyRedeemed: false, amountMinorAfter: 750, kind: "percent_off", value: 25 });

    const replay = await app.inject({
      method: "POST",
      url: `${promosUrl(orgA)}/redeem`,
      payload: { code: promoCode, workspaceId, baseAmountMinor: 1000 },
      headers: H(userA.cookie),
    });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toMatchObject({ applied: true, alreadyRedeemed: true, amountMinorAfter: 750 });

    const after = await app.inject({ method: "GET", url: promosUrl(orgA), headers: H(userA.cookie) });
    const afterItems = (after.json() as { items: Array<{ id: string; redeemedCount: number }> }).items;
    expect(afterItems.find((i) => i.id === createdBody.id)?.redeemedCount).toBe(1);
  }, T);

  it("exhausted promo -> 409; unknown and expired codes are the same 404", async () => {
    const limitedCode = `D8ONLY1-${stamp}`;
    const created = await app.inject({
      method: "POST",
      url: promosUrl(orgA),
      payload: { code: limitedCode, kind: "amount_off_minor", value: 100, maxRedemptions: 1 },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);

    const first = await app.inject({
      method: "POST",
      url: `${promosUrl(orgA)}/redeem`,
      payload: { code: limitedCode, workspaceId: `${workspaceId}-a` },
      headers: H(userA.cookie),
    });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ applied: true, alreadyRedeemed: false });

    const second = await app.inject({
      method: "POST",
      url: `${promosUrl(orgA)}/redeem`,
      payload: { code: limitedCode, workspaceId: `${workspaceId}-b` },
      headers: H(userA.cookie),
    });
    expect(second.statusCode, second.body).toBe(409);
    expect(second.json()).toMatchObject({ code: "promo_exhausted" });

    const unknown = await app.inject({
      method: "POST",
      url: `${promosUrl(orgA)}/redeem`,
      payload: { code: `NOPE-${stamp}`, workspaceId },
      headers: H(userA.cookie),
    });
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(unknown.json()).toMatchObject({ code: "promo_invalid" });

    const expiredCode = `D8OLD-${stamp}`;
    const expiredCreated = await app.inject({
      method: "POST",
      url: promosUrl(orgA),
      payload: {
        code: expiredCode,
        kind: "percent_off",
        value: 10,
        expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      },
      headers: H(userA.cookie),
    });
    expect(expiredCreated.statusCode, expiredCreated.body).toBe(201);
    const expired = await app.inject({
      method: "POST",
      url: `${promosUrl(orgA)}/redeem`,
      payload: { code: expiredCode, workspaceId },
      headers: H(userA.cookie),
    });
    expect(expired.statusCode, expired.body).toBe(404);
    expect(expired.json()).toMatchObject({ code: "promo_invalid" });
  }, T);

  it("cross-org agent pricing is 404; readonly can read plans but cannot write or manage promos", async () => {
    // userB owns orgB; orgA's agent does not belong to orgB -> 404.
    const crossOrg = await app.inject({
      method: "POST",
      url: pricingUrl(orgB),
      payload: { model: "per_run", amountMinor: 2000, currency: "USD", displayText: "$20 per run" },
      headers: H(userB.cookie),
    });
    expect(crossOrg.statusCode, crossOrg.body).toBe(404);
    expect(crossOrg.json()).toMatchObject({ code: "not_found" });

    const foreignRead = await app.inject({ method: "GET", url: pricingUrl(orgA), headers: H(userB.cookie) });
    expect(foreignRead.statusCode, foreignRead.body).toBe(404);

    const readonlyRead = await app.inject({ method: "GET", url: pricingUrl(orgA), headers: H(userR.cookie) });
    expect(readonlyRead.statusCode, readonlyRead.body).toBe(200);

    const readonlyWrite = await app.inject({
      method: "POST",
      url: pricingUrl(orgA),
      payload: { model: "free", displayText: "Free" },
      headers: H(userR.cookie),
    });
    expect(readonlyWrite.statusCode, readonlyWrite.body).toBe(403);
    expect(readonlyWrite.json()).toMatchObject({ code: "forbidden" });

    const readonlyPromoCreate = await app.inject({
      method: "POST",
      url: promosUrl(orgA),
      payload: { code: `D8RO-${stamp}`, kind: "percent_off", value: 10 },
      headers: H(userR.cookie),
    });
    expect(readonlyPromoCreate.statusCode, readonlyPromoCreate.body).toBe(403);

    const readonlyPromoList = await app.inject({ method: "GET", url: promosUrl(orgA), headers: H(userR.cookie) });
    expect(readonlyPromoList.statusCode, readonlyPromoList.body).toBe(403);
  }, T);
});
