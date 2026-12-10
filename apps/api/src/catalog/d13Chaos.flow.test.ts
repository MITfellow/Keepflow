import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { and, eq, gte, inArray } from "drizzle-orm";
import { closeDb, getDb } from "../db/client.js";
import {
  agents,
  agentVersions,
  auditEvents,
  organizationMembers,
  organizations,
  outboxEvents,
  publishers,
  reviewDecisions,
  sessions,
  uploadSessions,
  users,
} from "../db/schema.js";
import { hashPassword } from "../auth.js";
import { drainOutbox, emitOutbox, startOutboxRelay } from "./outbox.js";
import { UPLOAD_DIR, createUploadSession, deleteUploadFiles, putPart, sweepExpiredUploads } from "./uploads.js";
import { publishDueScheduled } from "./reviewDecisions.js";
import {
  createEndpoint as svcCreateEndpoint,
  deliverPendingWebhooks,
  dispatchWebhookEvent,
  webhookDeliveries,
  webhookEndpoints,
  type WebhookFetchFn,
} from "../engagement/service.js";

/**
 * D13 chaos evidence (live DB): outbox relay restart idempotency,
 * expired-upload sweeper, scheduled-publish sweep, and a webhook
 * worker killed mid-delivery (throwing fetch) recovering on retry.
 * Skipped when DATABASE_URL is unset.
 *
 * Run serially with the API stopped: a running API starts the outbox
 * relay and the scheduled-publish timer, which drain the same global
 * queues and would race the exact delivered-count assertions below.
 * Webhook drains are scoped with `deliveryId` so unrelated pending
 * deliveries in the shared dev DB are never attempted by this suite.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const MiB = 1024 * 1024;
const T = 60_000;

function dbOrThrow() {
  const db = getDb(url);
  if (!db) throw new Error("db missing");
  return db;
}

describeDb("d13 chaos (live DB)", () => {
  const stamp = Date.now();
  const startedAt = new Date();
  const userIds: string[] = [];
  const emails: string[] = [];
  const uploadIds: string[] = [];

  let userId = "";
  let orgId = "";
  let agentSlug = "";
  let agentId = "";
  let versionId = "";

  const fakeResolver = async (): Promise<string[]> => ["93.184.216.34"];

  afterAll(async () => {
    for (const id of uploadIds) {
      await deleteUploadFiles(id).catch(() => undefined);
    }
    const db = getDb(url);
    if (db) {
      if (orgId) {
        await db.delete(webhookDeliveries).where(eq(webhookDeliveries.organizationId, orgId));
        await db.delete(webhookEndpoints).where(eq(webhookEndpoints.organizationId, orgId));
        await db.delete(outboxEvents).where(eq(outboxEvents.organizationId, orgId));
        await db.delete(uploadSessions).where(eq(uploadSessions.organizationId, orgId));
      }
      if (versionId) {
        await db.delete(reviewDecisions).where(eq(reviewDecisions.agentVersionId, versionId));
      }
      if (agentId) {
        await db.delete(agentVersions).where(eq(agentVersions.agentId, agentId));
        await db.delete(agents).where(eq(agents.id, agentId));
      }
      // publishDueScheduled audits as actor "system"; delete only the
      // rows whose inputSummary names this suite's agent slug.
      const sysRows = await db
        .select({ id: auditEvents.id, inputSummary: auditEvents.inputSummary })
        .from(auditEvents)
        .where(and(eq(auditEvents.actor, "system"), gte(auditEvents.at, startedAt)));
      const sysIds = sysRows
        .filter((r) => (r.inputSummary as { slug?: string } | null)?.slug === agentSlug)
        .map((r) => r.id);
      if (sysIds.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.id, sysIds));
      }
      if (orgId) {
        await db.delete(publishers).where(eq(publishers.organizationId, orgId));
        await db.delete(organizationMembers).where(eq(organizationMembers.organizationId, orgId));
        await db.delete(organizations).where(eq(organizations.id, orgId));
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
    await closeDb();
  });

  it("setup: user, org+owner, publisher/agent with one due scheduled submitted version", async () => {
    const db = dbOrThrow();
    const email = `d13-chaos-${stamp}@example.invalid`;
    const [user] = await db
      .insert(users)
      .values({ email, name: "D13 Chaos", passwordHash: hashPassword("correct-horse-battery") })
      .returning({ id: users.id });
    if (!user) throw new Error("user insert failed");
    userId = user.id;
    userIds.push(user.id);
    emails.push(email);

    const [org] = await db
      .insert(organizations)
      .values({ slug: `d13-org-${stamp}`, name: `D13 Chaos Org ${stamp}`, createdBy: user.id })
      .returning({ id: organizations.id });
    if (!org) throw new Error("org insert failed");
    orgId = org.id;
    await db.insert(organizationMembers).values({ organizationId: org.id, userId: user.id, role: "owner" });

    const [publisher] = await db
      .insert(publishers)
      .values({ slug: `d13-pub-${stamp}`, name: "D13 Chaos Publisher", organizationId: org.id })
      .returning({ id: publishers.id });
    if (!publisher) throw new Error("publisher insert failed");

    agentSlug = `d13-agent-${stamp}`;
    const [agent] = await db
      .insert(agents)
      .values({ slug: agentSlug, publisherId: publisher.id, ownerId: user.id })
      .returning({ id: agents.id });
    if (!agent) throw new Error("agent insert failed");
    agentId = agent.id;

    const [version] = await db
      .insert(agentVersions)
      .values({
        agentId: agent.id,
        version: "9.9.13",
        manifest: { slug: agentSlug, version: "9.9.13" },
        changelog: "D13 chaos fixture",
        state: "submitted",
        contentHash: "d13-chaos-content-hash",
        scheduledPublishAt: new Date(Date.now() - 60_000),
      })
      .returning({ id: agentVersions.id });
    if (!version) throw new Error("version insert failed");
    versionId = version.id;
    expect(versionId).toBeTruthy();
  }, T);

  it("outbox relay restart: drain delivers 3 once; re-drains (incl. after relay restart) change nothing", async () => {
    const db = dbOrThrow();
    // Clean slate (global queue) so the delivered count below is exact.
    for (let i = 0; i < 5; i += 1) {
      const drained = await drainOutbox(db, { limit: 100 });
      if (drained.delivered === 0) break;
    }

    const aggregateId = randomUUID();
    const ids = await emitOutbox(
      db,
      [0, 1, 2].map((n) => ({
        organizationId: orgId,
        aggregateType: "agent_version",
        aggregateId,
        eventType: "version.published",
        payload: { chaos: "d13", n },
      })),
    );
    expect(ids).toHaveLength(3);

    const firstNow = new Date();
    const first = await drainOutbox(db, { now: firstNow });
    expect(first.delivered).toBe(3);
    expect([...first.ids].sort()).toEqual([...ids].sort());

    const stampsAfterFirst = new Map<string, number>();
    for (const id of ids) {
      const rows = await db.select().from(outboxEvents).where(eq(outboxEvents.id, id));
      expect(rows[0]?.publishedAt).not.toBeNull();
      stampsAfterFirst.set(id, rows[0]!.publishedAt!.getTime());
    }

    const second = await drainOutbox(db, { now: new Date(firstNow.getTime() + 5_000) });
    expect(second.delivered).toBe(0);
    expect(second.ids).toHaveLength(0);

    // Simulate a relay restart: the relay is stateless (timer + DB
    // drain), so a fresh relay handle plus a drain must be a no-op.
    const relay = startOutboxRelay(db);
    relay.stop();
    const afterRestart = await drainOutbox(db, { now: new Date(firstNow.getTime() + 10_000) });
    expect(afterRestart.delivered).toBe(0);

    for (const id of ids) {
      const rows = await db.select().from(outboxEvents).where(eq(outboxEvents.id, id));
      expect(rows[0]?.publishedAt?.getTime()).toBe(stampsAfterFirst.get(id));
    }
  }, T);

  it("upload sweeper: force-expired session row and part directory are removed", async () => {
    const db = dbOrThrow();
    const session = await createUploadSession(db, {
      orgId,
      actorId: userId,
      filename: "chaos.zip",
      totalSize: MiB,
      partSize: MiB,
    });
    uploadIds.push(session.id);
    await putPart(db, {
      orgId,
      uploadId: session.id,
      partNumber: 1,
      bytes: Buffer.from("d13 chaos stale part"),
    });
    await db.update(uploadSessions).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(uploadSessions.id, session.id));

    const root = process.env.UPLOAD_DIR?.trim() ? process.env.UPLOAD_DIR : UPLOAD_DIR;
    const dir = path.join(root, session.id);
    expect(existsSync(dir)).toBe(true);

    const result = await sweepExpiredUploads(db, new Date());
    expect(result.expiredSessionsDeleted).toBeGreaterThanOrEqual(1);
    const rows = await db.select({ id: uploadSessions.id }).from(uploadSessions).where(eq(uploadSessions.id, session.id));
    expect(rows).toHaveLength(0);
    expect(existsSync(dir)).toBe(false);
  }, T);

  it("scheduled publish sweep: due submitted version publishes with one version.published outbox row; re-sweep is a no-op for it", async () => {
    const db = dbOrThrow();
    const before = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.aggregateId, versionId), eq(outboxEvents.eventType, "version.published")));
    expect(before).toHaveLength(0);

    const swept = await publishDueScheduled(db, new Date());
    expect(swept.versionIds).toContain(versionId);

    const rows = await db.select().from(agentVersions).where(eq(agentVersions.id, versionId));
    expect(rows[0]?.state).toBe("published");
    expect(rows[0]?.publishedAt).not.toBeNull();
    expect(rows[0]?.scheduledPublishAt).toBeNull();

    const after = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.aggregateId, versionId), eq(outboxEvents.eventType, "version.published")));
    expect(after).toHaveLength(1);

    const again = await publishDueScheduled(db, new Date());
    expect(again.versionIds).not.toContain(versionId);
    const stillOne = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.aggregateId, versionId), eq(outboxEvents.eventType, "version.published")));
    expect(stillOne).toHaveLength(1);
  }, T);

  it("webhook worker killed mid-delivery: failed attempt stays pending, retry delivers; sibling delivery untouched until its own drain", async () => {
    const db = dbOrThrow();
    await svcCreateEndpoint(db, {
      orgId,
      actorId: userId,
      url: "https://hooks.example.com/d13-chaos",
      events: [],
      resolver: fakeResolver,
    });

    const d1 = await dispatchWebhookEvent(db, {
      organizationId: orgId,
      eventType: "version.published",
      payload: { chaos: "d13", round: 1 },
    });
    const d2 = await dispatchWebhookEvent(db, {
      organizationId: orgId,
      eventType: "version.published",
      payload: { chaos: "d13", round: 2 },
    });
    expect(d1.enqueued).toBe(1);
    expect(d2.enqueued).toBe(1);
    const firstId = d1.deliveryIds[0]!;
    const secondId = d2.deliveryIds[0]!;

    const killFetch: WebhookFetchFn = async () => {
      throw new Error("chaos: worker killed mid-delivery");
    };
    const okFetch: WebhookFetchFn = async () => ({ status: 200, body: "ok" });
    const t0 = new Date();

    const killed = await deliverPendingWebhooks(db, {
      deliveryId: firstId,
      now: t0,
      fetchFn: killFetch,
      resolver: fakeResolver,
      random: () => 0.5,
    });
    expect(killed.attempted).toBe(1);
    expect(killed.failed).toBe(1);
    expect(killed.delivered).toBe(0);
    expect(killed.outcomes[0]).toMatchObject({ id: firstId, status: "pending", attempts: 1 });
    expect(killed.outcomes[0]?.nextAttemptAt).toBeTruthy();

    const firstRow = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, firstId));
    expect(firstRow[0]?.status).toBe("pending");
    expect(firstRow[0]?.attempts).toBe(1);
    expect(firstRow[0]?.lastError).toContain("chaos: worker killed");

    // The kill consumed nothing else: sibling still pending, 0 attempts.
    const siblingBefore = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, secondId));
    expect(siblingBefore[0]?.status).toBe("pending");
    expect(siblingBefore[0]?.attempts).toBe(0);

    const retryNow = new Date(new Date(killed.outcomes[0]!.nextAttemptAt!).getTime() + 1_000);
    const retried = await deliverPendingWebhooks(db, {
      deliveryId: firstId,
      now: retryNow,
      fetchFn: okFetch,
      resolver: fakeResolver,
      random: () => 0.5,
    });
    expect(retried.delivered).toBe(1);
    expect(retried.outcomes[0]).toMatchObject({ id: firstId, status: "delivered", attempts: 2 });

    const retriedRow = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, firstId));
    expect(retriedRow[0]?.status).toBe("delivered");
    expect(retriedRow[0]?.attempts).toBe(2);
    expect(retriedRow[0]?.deliveredAt).not.toBeNull();

    const sibling = await deliverPendingWebhooks(db, {
      deliveryId: secondId,
      now: new Date(),
      fetchFn: okFetch,
      resolver: fakeResolver,
      random: () => 0.5,
    });
    expect(sibling.delivered).toBe(1);
    expect(sibling.outcomes[0]).toMatchObject({ id: secondId, status: "delivered", attempts: 1 });
  }, T);
});
