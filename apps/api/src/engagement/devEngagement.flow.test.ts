import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { and, eq, gte, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agents,
  auditEvents,
  organizationMembers,
  organizations,
  publishers,
  reviewerAccess,
  reviews,
  runEvents,
  runs,
  sessions,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";
import { registerDevEngagementRoutes } from "../routes/devEngagement.js";
import {
  createEndpoint as svcCreateEndpoint,
  deliverPendingWebhooks,
  dispatchWebhookEvent,
  reviewResponses,
  runShares,
  supportMessages,
  supportThreads,
  verifyWebhookSignature,
  webhookDeliveries,
  webhookEndpoints,
  reports,
  type WebhookFetchFn,
} from "./service.js";

/**
 * Developer Portal engagement flows (D11) against the real database:
 * report submit → reviewer list/status; publisher review response
 * (attribution, duplicate 409, cross-org 404); support thread
 * consumer→publisher; run share create → public redacted resolve
 * (seeded canaries absent) → revoke 404; webhooks end to end
 * (SSRF-blocked create, signed delivery verified with the shown-once
 * secret, retry/backoff to dead, auto-disable after 10 consecutive
 * failures, route-level test delivery, delete). Skipped when
 * DATABASE_URL is unset. Requires migration 0029. Routes are
 * registered on the buildApp instance here because index.ts wiring
 * is the coordinator's step (no index edit in this workstream) —
 * remove the registration line after the coordinator wires
 * registerDevEngagementRoutes into buildApp.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const CANARY_SK = "sk-canaryd11deadbeefcafe1234";
const CANARY_BEARER_VALUE = "canarybearervalue987654321";
const CANARY_JWT =
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjYW5hcnkta2V5LTEyMzQ1Njc4OTAifQ.signaturepart1234567890";

describeDb("dev engagement (live DB)", () => {
  const startedAt = new Date();
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));

  const fakeResolver = async (): Promise<string[]> => ["93.184.216.34"];
  interface Captured { url: string; headers: Record<string, string>; body: string }
  const routeCaptured: Captured[] = [];
  const routeFetchFn: WebhookFetchFn = async (u, init) => {
    routeCaptured.push({ url: u, headers: init.headers, body: init.body });
    return { status: 200, body: "ok" };
  };
  registerDevEngagementRoutes(app, {
    databaseUrl: url,
    webhookResolver: fakeResolver,
    webhookFetchFn: routeFetchFn,
  });

  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  const agentSlugs: string[] = [`d11-agent-${stamp}`];
  const workspaceIds: string[] = [];
  const reviewIds: string[] = [];
  const threadIds: string[] = [];
  const runIds: string[] = [];
  const endpointIds: string[] = [];

  const T = 60_000;
  const H = (cookie: string) => ({ cookie });

  interface TestUser { id: string; email: string; cookie: string }
  let consumer: TestUser;
  let publisherDev: TestUser;
  let analyst: TestUser;
  let otherOrgDev: TestUser;
  let reviewer: TestUser;
  let outsider: TestUser;
  let orgP = "";
  let orgB = "";
  let agentId = "";
  let review1Id = "";
  let threadId = "";
  let runId = "";
  let endpoint1Id = "";
  let endpoint1Secret = "";
  let reportId = "";

  async function makeUser(tag: string): Promise<TestUser> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    seq += 1;
    const email = `d11-${tag}-${stamp}-${seq}@example.invalid`;
    const [user] = await db
      .insert(users)
      .values({ email, name: `D11 ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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

  async function makeOrg(slugTag: string, creator: TestUser): Promise<string> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [org] = await db
      .insert(organizations)
      .values({ slug: `d11-${slugTag}-${stamp}`, name: `D11 ${slugTag} Org`, createdBy: creator.id })
      .returning({ id: organizations.id });
    if (!org) throw new Error("org insert failed");
    orgIds.push(org.id);
    return org.id;
  }

  async function addMember(orgId: string, userId: string, role: "owner" | "analyst"): Promise<void> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await db.insert(organizationMembers).values({ organizationId: orgId, userId, role });
  }

  async function makeWorkspace(owner: TestUser, tag: string): Promise<string> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [ws] = await db
      .insert(workspaces)
      .values({ name: `D11 Workspace ${tag} ${stamp}`, ownerId: owner.id })
      .returning({ id: workspaces.id });
    if (!ws) throw new Error("workspace insert failed");
    await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: owner.id, role: "owner" });
    workspaceIds.push(ws.id);
    return ws.id;
  }

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      const agentRows = agentSlugs.length
        ? await db.select({ id: agents.id }).from(agents).where(inArray(agents.slug, agentSlugs))
        : [];
      const agentIds = agentRows.map((r) => r.id);
      if (orgIds.length) {
        await db.delete(webhookDeliveries).where(inArray(webhookDeliveries.organizationId, orgIds)).catch(() => {});
        await db.delete(webhookEndpoints).where(inArray(webhookEndpoints.organizationId, orgIds)).catch(() => {});
        await db.delete(runShares).where(inArray(runShares.organizationId, orgIds)).catch(() => {});
        await db.delete(supportThreads).where(inArray(supportThreads.organizationId, orgIds)).catch(() => {});
        await db.delete(reviewResponses).where(inArray(reviewResponses.organizationId, orgIds)).catch(() => {});
      }
      if (threadIds.length) {
        await db.delete(supportMessages).where(inArray(supportMessages.threadId, threadIds)).catch(() => {});
        await db.delete(supportThreads).where(inArray(supportThreads.id, threadIds)).catch(() => {});
      }
      if (runIds.length) {
        await db.delete(runShares).where(inArray(runShares.runId, runIds)).catch(() => {});
        await db.delete(runEvents).where(inArray(runEvents.runId, runIds)).catch(() => {});
        await db.delete(runs).where(inArray(runs.id, runIds)).catch(() => {});
      }
      if (reviewIds.length) {
        await db.delete(reviewResponses).where(inArray(reviewResponses.reviewId, reviewIds)).catch(() => {});
        await db.delete(reviews).where(inArray(reviews.id, reviewIds)).catch(() => {});
      }
      if (agentIds.length) {
        await db.delete(reports).where(inArray(reports.agentId, agentIds)).catch(() => {});
        await db.delete(agents).where(inArray(agents.id, agentIds)).catch(() => {});
      }
      if (orgIds.length) {
        await db.delete(publishers).where(inArray(publishers.organizationId, orgIds)).catch(() => {});
        await db.delete(organizationMembers).where(inArray(organizationMembers.organizationId, orgIds)).catch(() => {});
      }
      const actors = [...userIds, ...emails];
      if (actors.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.actor, actors)).catch(() => {});
      }
      // Shared-link access audits carry actor "shared_link" (not a user
      // id); they still FK-reference the consumer workspace, so clear
      // audits by workspace before deleting workspaces.
      if (workspaceIds.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, workspaceIds)).catch(() => {});
      }
      await db
        .delete(auditEvents)
        .where(
          and(
            eq(auditEvents.action, "webhook_endpoint.autodisabled"),
            gte(auditEvents.at, startedAt),
          ),
        )
        .catch(() => {});
      await db
        .delete(auditEvents)
        .where(and(eq(auditEvents.actor, "shared_link"), gte(auditEvents.at, startedAt)))
        .catch(() => {});
      if (userIds.length) {
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.userId, userIds)).catch(() => {});
        await db.delete(reviewerAccess).where(inArray(reviewerAccess.userId, userIds)).catch(() => {});
      }
      if (workspaceIds.length) {
        await db.delete(workspaces).where(inArray(workspaces.id, workspaceIds)).catch(() => {});
      }
      if (orgIds.length) {
        await db.delete(organizations).where(inArray(organizations.id, orgIds)).catch(() => {});
      }
      if (userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, userIds)).catch(() => {});
        await db.delete(users).where(inArray(users.id, userIds)).catch(() => {});
      }
    }
    await app.close();
    await closeDb();
  });

  it("setup: users, orgs, publisher agent, workspaces, review, canary run", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    consumer = await makeUser("consumer");
    publisherDev = await makeUser("publisher");
    analyst = await makeUser("analyst");
    otherOrgDev = await makeUser("otherorg");
    reviewer = await makeUser("reviewer");
    outsider = await makeUser("outsider");

    orgP = await makeOrg("p", publisherDev);
    orgB = await makeOrg("b", otherOrgDev);
    await addMember(orgP, publisherDev.id, "owner");
    await addMember(orgP, analyst.id, "analyst");
    await addMember(orgB, otherOrgDev.id, "owner");

    const [pub] = await db
      .insert(publishers)
      .values({ slug: `d11-pub-${stamp}`, name: "D11 Publisher", organizationId: orgP })
      .returning({ id: publishers.id });
    if (!pub) throw new Error("publisher insert failed");
    const [agent] = await db
      .insert(agents)
      .values({ slug: agentSlugs[0]!, publisherId: pub.id, ownerId: publisherDev.id })
      .returning({ id: agents.id });
    if (!agent) throw new Error("agent insert failed");
    agentId = agent.id;

    await db.insert(reviewerAccess).values({ userId: reviewer.id, tier: "standard", enabled: true });

    const ws = await makeWorkspace(consumer, "consumer");
    await makeWorkspace(outsider, "outsider");
    expect(ws).toBeTruthy();

    const [review] = await db
      .insert(reviews)
      .values({
        agentId,
        userId: consumer.id,
        stars: 4,
        title: "Mostly good",
        body: "Export truncated once.",
      })
      .returning({ id: reviews.id });
    if (!review) throw new Error("review insert failed");
    review1Id = review.id;
    reviewIds.push(review.id);

    const [run] = await db
      .insert(runs)
      .values({
        workspaceId: ws,
        agentId,
        task: `d11 shared task ${CANARY_SK} ${"y".repeat(600)}`,
        status: "completed",
        costMinor: 123,
        input: { agentSlug: agentSlugs[0] },
        output: {
          note: `auth was Bearer ${CANARY_BEARER_VALUE}`,
          jwt: CANARY_JWT,
          summary: "all good",
        },
      })
      .returning({ id: runs.id });
    if (!run) throw new Error("run insert failed");
    runId = run.id;
    runIds.push(run.id);
    await db.insert(runEvents).values({
      runId: run.id,
      seq: 1,
      type: "model.output",
      payload: { text: `leaked ${CANARY_SK} here`, apiKey: "api_key=canaryapikeyvalue1" },
    });
  }, T);

  it("report: submit → reviewer list → status patch; non-reviewer 403; unknown agent 404", async () => {
    const created = await app.inject({
      method: "POST",
      url: `/v1/agents/${agentSlugs[0]}/reports`,
      payload: { reason: "Export is broken", details: "The CSV export truncates mid-row." },
      headers: H(consumer.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const report = created.json() as { id: string; status: string; agentSlug: string };
    reportId = report.id;
    expect(report.status).toBe("open");
    expect(report.agentSlug).toBe(agentSlugs[0]);

    const missing = await app.inject({
      method: "POST",
      url: "/v1/agents/d11-no-such-agent/reports",
      payload: { reason: "anything" },
      headers: H(consumer.cookie),
    });
    expect(missing.statusCode, missing.body).toBe(404);

    const denied = await app.inject({
      method: "GET",
      url: "/dev/v1/review/reports?status=open",
      headers: H(consumer.cookie),
    });
    expect(denied.statusCode, denied.body).toBe(403);

    const listed = await app.inject({
      method: "GET",
      url: "/dev/v1/review/reports?status=open",
      headers: H(reviewer.cookie),
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const items = (listed.json() as { items: Array<{ id: string }> }).items;
    expect(items.some((i) => i.id === reportId)).toBe(true);

    // Status changes now require a hardware-key assertion (D13 follow-up);
    // the assertion-carrying success path is covered in
    // reportsDeadline.flow.test.ts. Without one: 403 hardware_key_invalid.
    const patched = await app.inject({
      method: "PATCH",
      url: `/dev/v1/review/reports/${reportId}`,
      payload: { status: "triaged" },
      headers: H(reviewer.cookie),
    });
    expect(patched.statusCode, patched.body).toBe(403);
    expect((patched.json() as { code: string }).code).toBe("hardware_key_invalid");

    const bogus = await app.inject({
      method: "PATCH",
      url: `/dev/v1/review/reports/${reportId}`,
      payload: { status: "nope" },
      headers: H(reviewer.cookie),
    });
    expect(bogus.statusCode, bogus.body).toBe(422);
  }, T);

  it("review response: attributed reply, duplicate 409, cross-org 404, readonly 403, markup 422", async () => {
    const readonly = await app.inject({
      method: "POST",
      url: `/dev/v1/reviews/${review1Id}/response`,
      payload: { body: "Thanks!" },
      headers: H(analyst.cookie),
    });
    expect(readonly.statusCode, readonly.body).toBe(403);

    const crossOrg = await app.inject({
      method: "POST",
      url: `/dev/v1/reviews/${review1Id}/response`,
      payload: { body: "Thanks!" },
      headers: H(otherOrgDev.cookie),
    });
    expect(crossOrg.statusCode, crossOrg.body).toBe(404);

    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/reviews/${review1Id}/response`,
      payload: { body: "Thanks for flagging this — fixed in 1.0.1." },
      headers: H(publisherDev.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const body = created.json() as { organizationId: string; authorUserId: string; reviewId: string };
    expect(body.organizationId).toBe(orgP);
    expect(body.authorUserId).toBe(publisherDev.id);
    expect(body.reviewId).toBe(review1Id);

    const dup = await app.inject({
      method: "POST",
      url: `/dev/v1/reviews/${review1Id}/response`,
      payload: { body: "Second reply" },
      headers: H(publisherDev.cookie),
    });
    expect(dup.statusCode, dup.body).toBe(409);

    // Storefront contract sync: reviews.publisher_response carries it.
    const storefront = await app.inject({ method: "GET", url: `/v1/agents/${agentSlugs[0]}/reviews` });
    expect(storefront.statusCode, storefront.body).toBe(200);
    const reviewItems = (storefront.json() as { items: Array<{ id: string; publisherResponse: string | null }> }).items;
    const synced = reviewItems.find((r) => r.id === review1Id);
    expect(synced?.publisherResponse).toBe("Thanks for flagging this — fixed in 1.0.1.");

    // Markup body on a second review → 422 plain-text policy.
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [review2] = await db
      .insert(reviews)
      .values({ agentId, userId: outsider.id, stars: 2, title: "Meh", body: "It broke." })
      .returning({ id: reviews.id });
    if (!review2) throw new Error("review2 insert failed");
    reviewIds.push(review2.id);
    const markup = await app.inject({
      method: "POST",
      url: `/dev/v1/reviews/${review2.id}/response`,
      payload: { body: "Sorry — <script>alert(1)</script> see docs." },
      headers: H(publisherDev.cookie),
    });
    expect(markup.statusCode, markup.body).toBe(422);
  }, T);

  it("support: consumer thread + message → publisher inbox reply → consumer reads it", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/dev/v1/support/threads",
      payload: { agentSlug: agentSlugs[0], subject: "Export truncated" },
      headers: H(consumer.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const thread = created.json() as { id: string; organizationId: string };
    threadId = thread.id;
    threadIds.push(thread.id);
    expect(thread.organizationId).toBe(orgP);

    const first = await app.inject({
      method: "POST",
      url: `/dev/v1/support/threads/${threadId}/messages`,
      payload: { body: "The CSV export cuts off after row 40." },
      headers: H(consumer.cookie),
    });
    expect(first.statusCode, first.body).toBe(201);
    expect((first.json() as { authorKind: string }).authorKind).toBe("consumer");

    const outsiderPost = await app.inject({
      method: "POST",
      url: `/dev/v1/support/threads/${threadId}/messages`,
      payload: { body: "not my thread" },
      headers: H(outsider.cookie),
    });
    expect(outsiderPost.statusCode, outsiderPost.body).toBe(404);

    const inbox = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgP}/support/threads`,
      headers: H(publisherDev.cookie),
    });
    expect(inbox.statusCode, inbox.body).toBe(200);
    const inboxItems = (inbox.json() as { items: Array<{ id: string }> }).items;
    expect(inboxItems.some((t) => t.id === threadId)).toBe(true);

    const crossOrgInbox = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgP}/support/threads`,
      headers: H(otherOrgDev.cookie),
    });
    expect(crossOrgInbox.statusCode, crossOrgInbox.body).toBe(404);

    const orgMessages = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgP}/support/threads/${threadId}/messages`,
      headers: H(analyst.cookie),
    });
    expect(orgMessages.statusCode, orgMessages.body).toBe(200);
    expect((orgMessages.json() as { items: unknown[] }).items).toHaveLength(1);

    const reply = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgP}/support/threads/${threadId}/messages`,
      payload: { body: "Fixed in 1.0.1 — please re-export." },
      headers: H(publisherDev.cookie),
    });
    expect(reply.statusCode, reply.body).toBe(201);
    expect((reply.json() as { authorKind: string }).authorKind).toBe("publisher");

    const consumerView = await app.inject({
      method: "GET",
      url: `/dev/v1/support/threads/${threadId}/messages`,
      headers: H(consumer.cookie),
    });
    expect(consumerView.statusCode, consumerView.body).toBe(200);
    const items = (consumerView.json() as { items: Array<{ authorKind: string }> }).items;
    expect(items).toHaveLength(2);
    expect(items[1]?.authorKind).toBe("publisher");
  }, T);

  it("run share: owner creates, public view has no canary, revoke kills the link", async () => {
    const outsiderShare = await app.inject({
      method: "POST",
      url: `/v1/runs/${runId}/share`,
      payload: { organizationId: orgP },
      headers: H(outsider.cookie),
    });
    expect(outsiderShare.statusCode, outsiderShare.body).toBe(404);

    const created = await app.inject({
      method: "POST",
      url: `/v1/runs/${runId}/share`,
      payload: { organizationId: orgP },
      headers: H(consumer.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const share = created.json() as { shareId: string; token: string; sharePath: string; expiresAt: string };
    expect(share.sharePath).toBe(`/dev/v1/support/shared/${share.token}`);

    const pub = await app.inject({ method: "GET", url: share.sharePath });
    expect(pub.statusCode, pub.body).toBe(200);
    expect(pub.body).not.toContain(CANARY_SK);
    expect(pub.body).not.toContain("sk-canary");
    expect(pub.body).not.toContain(CANARY_BEARER_VALUE);
    expect(pub.body).not.toContain(CANARY_JWT);
    expect(pub.body).not.toContain("canaryapikeyvalue1");
    expect(pub.body).toContain("[REDACTED]");
    const view = pub.json() as { task: string; costMinor: number; events: Array<{ payload: unknown }> };
    expect(view.task.length).toBeLessThanOrEqual(500);
    expect(view.costMinor).toBe(123);
    expect(JSON.stringify(view.events)).not.toContain("sk-canary");

    const revoked = await app.inject({
      method: "POST",
      url: `/v1/runs/${runId}/share/revoke`,
      payload: { shareId: share.shareId },
      headers: H(consumer.cookie),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);

    const gone = await app.inject({ method: "GET", url: share.sharePath });
    expect(gone.statusCode, gone.body).toBe(404);

    // Revoking twice is idempotent.
    const again = await app.inject({
      method: "POST",
      url: `/v1/runs/${runId}/share/revoke`,
      payload: { shareId: share.shareId },
      headers: H(consumer.cookie),
    });
    expect(again.statusCode, again.body).toBe(200);
  }, T);

  it("webhooks: create (secret once), SSRF block, signed delivery verifies, test route delivers", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    const ssrf = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgP}/webhooks`,
      payload: { url: "http://127.0.0.1:9/hook" },
      headers: H(publisherDev.cookie),
    });
    expect(ssrf.statusCode, ssrf.body).toBe(422);
    expect((ssrf.json() as { code?: string }).code).toBe("ssrf_blocked");

    const readonlyCreate = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgP}/webhooks`,
      payload: { url: "https://hooks.example.com/d11" },
      headers: H(analyst.cookie),
    });
    expect(readonlyCreate.statusCode, readonlyCreate.body).toBe(403);

    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgP}/webhooks`,
      payload: { url: "https://hooks.example.com/d11", events: ["version.published"] },
      headers: H(publisherDev.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const endpoint = created.json() as { id: string; secret: string };
    endpoint1Id = endpoint.id;
    endpoint1Secret = endpoint.secret;
    endpointIds.push(endpoint.id);
    expect(endpoint.secret.length).toBeGreaterThanOrEqual(32);
    expect(created.body).not.toContain("secretHash");

    const listed = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgP}/webhooks`,
      headers: H(publisherDev.cookie),
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.body).not.toContain(endpoint1Secret);
    expect(listed.body).not.toContain("secretHash");

    const dispatched = await dispatchWebhookEvent(db, {
      organizationId: orgP,
      eventType: "version.published",
      payload: { agentSlug: agentSlugs[0], version: "1.0.1" },
    });
    expect(dispatched.enqueued).toBe(1);

    const unsubscribed = await dispatchWebhookEvent(db, {
      organizationId: orgP,
      eventType: "release.stored",
      payload: { agentSlug: agentSlugs[0] },
    });
    expect(unsubscribed.enqueued).toBe(0);

    const captured: Captured[] = [];
    const captureFetch: WebhookFetchFn = async (u, init) => {
      captured.push({ url: u, headers: init.headers, body: init.body });
      return { status: 200, body: "ok" };
    };
    const delivered = await deliverPendingWebhooks(db, {
      fetchFn: captureFetch,
      resolver: fakeResolver,
      random: () => 0.5,
    });
    expect(delivered.delivered).toBe(1);
    expect(captured).toHaveLength(1);
    const hit = captured[0]!;
    expect(hit.url).toBe("https://hooks.example.com/d11");
    const signature = hit.headers["x-agentstore-signature"] ?? "";
    expect(verifyWebhookSignature(endpoint1Secret, hit.body, signature)).toBe(true);
    const parsedBody = JSON.parse(hit.body) as {
      event_type: string;
      data: { version: string };
      delivery_id: string;
    };
    expect(parsedBody.event_type).toBe("version.published");
    expect(parsedBody.data.version).toBe("1.0.1");
    expect(parsedBody.delivery_id).toBe(delivered.outcomes[0]?.id);

    // Route-level test delivery uses the route-injected fetch (200).
    const tested = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgP}/webhooks/${endpoint1Id}/test`,
      headers: H(publisherDev.cookie),
    });
    expect(tested.statusCode, tested.body).toBe(200);
    expect((tested.json() as { status: string }).status).toBe("delivered");
    expect(routeCaptured.length).toBeGreaterThanOrEqual(1);
  }, T);

  it("webhooks: repeated 500s back off, go dead, and auto-disable the endpoint at 10 failures", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    const endpoint2 = await svcCreateEndpoint(db, {
      orgId: orgP,
      actorId: publisherDev.id,
      url: "https://hooks.example.com/fail",
      events: ["version.suspended"],
      resolver: fakeResolver,
    });
    endpointIds.push(endpoint2.id);

    const failFetch: WebhookFetchFn = async () => ({ status: 500, body: "nope" });
    const half = () => 0.5;

    async function drainUntilDead(nowRef: { now: Date }): Promise<string> {
      let lastStatus = "";
      for (let i = 0; i < 25; i += 1) {
        const res = await deliverPendingWebhooks(db!, {
          now: nowRef.now,
          fetchFn: failFetch,
          resolver: fakeResolver,
          random: half,
          limit: 5,
        });
        const outcome = res.outcomes.find((o) => o.status === "dead" || o.status === "pending");
        if (!outcome) break;
        lastStatus = outcome.status;
        if (outcome.status === "dead") break;
        if (outcome.nextAttemptAt) {
          nowRef.now = new Date(new Date(outcome.nextAttemptAt).getTime() + 1000);
        }
      }
      return lastStatus;
    }

    // First delivery: assert the exact 2-minute first backoff.
    const base = new Date("2026-12-10T00:00:00.000Z");
    await dispatchWebhookEvent(db, {
      organizationId: orgP,
      eventType: "version.suspended",
      payload: { round: 1 },
    });
    const first = await deliverPendingWebhooks(db, {
      now: base,
      fetchFn: failFetch,
      resolver: fakeResolver,
      random: half,
      limit: 5,
    });
    expect(first.failed).toBe(1);
    expect(first.outcomes[0]?.attempts).toBe(1);
    expect(first.outcomes[0]?.nextAttemptAt).toBe(new Date(base.getTime() + 2 * 60_000).toISOString());

    const cursor = { now: new Date(new Date(first.outcomes[0]!.nextAttemptAt!).getTime() + 1000) };
    expect(await drainUntilDead(cursor)).toBe("dead");

    // Endpoint still enabled after 5 failures (one dead delivery).
    const afterFirst = await db
      .select({ enabled: webhookEndpoints.enabled, failureCount: webhookEndpoints.failureCount })
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.id, endpoint2.id));
    expect(afterFirst[0]?.enabled).toBe(true);
    expect(afterFirst[0]?.failureCount).toBe(5);

    // Second delivery: 5 more failures → 10 consecutive → auto-disable.
    await dispatchWebhookEvent(db, {
      organizationId: orgP,
      eventType: "version.suspended",
      payload: { round: 2 },
    });
    expect(await drainUntilDead({ now: new Date() })).toBe("dead");

    const afterSecond = await db
      .select({ enabled: webhookEndpoints.enabled, failureCount: webhookEndpoints.failureCount })
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.id, endpoint2.id));
    expect(afterSecond[0]?.failureCount).toBeGreaterThanOrEqual(10);
    expect(afterSecond[0]?.enabled).toBe(false);

    const auditRows = await db
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "webhook_endpoint.autodisabled"), gte(auditEvents.at, startedAt)));
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
  }, T);

  it("webhooks: delete requires write role; deleted endpoint receives nothing", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    const readonlyDelete = await app.inject({
      method: "DELETE",
      url: `/dev/v1/organizations/${orgP}/webhooks/${endpoint1Id}`,
      headers: H(analyst.cookie),
    });
    expect(readonlyDelete.statusCode, readonlyDelete.body).toBe(403);

    const deleted = await app.inject({
      method: "DELETE",
      url: `/dev/v1/organizations/${orgP}/webhooks/${endpoint1Id}`,
      headers: H(publisherDev.cookie),
    });
    expect(deleted.statusCode, deleted.body).toBe(200);

    const listed = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgP}/webhooks`,
      headers: H(publisherDev.cookie),
    });
    const items = (listed.json() as { items: Array<{ id: string }> }).items;
    expect(items.some((i) => i.id === endpoint1Id)).toBe(false);

    const after = await dispatchWebhookEvent(db, {
      organizationId: orgP,
      eventType: "version.published",
      payload: { agentSlug: agentSlugs[0] },
    });
    expect(after.enqueued).toBe(0);
  }, T);
});
