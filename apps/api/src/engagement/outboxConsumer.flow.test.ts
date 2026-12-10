import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { closeDb, getDb } from "../db/client.js";
import {
  auditEvents,
  organizationMembers,
  organizations,
  outboxEvents,
  users,
} from "../db/schema.js";
import { hashPassword } from "../auth.js";
import { drainOutbox, emitOutbox, type OutboxDrainedEvent } from "../catalog/outbox.js";
import {
  consumeEngagementEvent,
  createEndpoint as svcCreateEndpoint,
  deliverPendingWebhooks,
  verifyWebhookSignature,
  webhookDeliveries,
  webhookEndpoints,
  type WebhookFetchFn,
} from "./service.js";

/**
 * Outbox -> engagement webhook consumer wiring (D13 completion, live
 * DB): emitOutbox(version.published) -> drainOutbox returns the event
 * -> consumeEngagementEvent enqueues exactly one delivery per endpoint
 * with payload.outboxEventId set -> replaying the same event dedupes
 * (still one delivery) -> deliverPendingWebhooks sends it signed ->
 * an unknown event type is ignored without throwing. Skipped when
 * DATABASE_URL is unset. No migration: existing tables only.
 *
 * Run serially with the API stopped (same constraint as
 * catalog/d13Chaos.flow.test.ts): a running API's relay drains the
 * shared global outbox queue and would race the exact drain/delivery
 * assertions below. Webhook drains are scoped with `deliveryId` so
 * unrelated pending deliveries are never attempted by this suite.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const T = 60_000;

function dbOrThrow() {
  const db = getDb(url);
  if (!db) throw new Error("db missing");
  return db;
}

describeDb("outbox consumer (live DB)", () => {
  const stamp = Date.now();
  const fakeResolver = async (): Promise<string[]> => ["93.184.216.34"];

  let userId = "";
  let orgId = "";
  let endpointId = "";
  let endpointSecret = "";
  let publishedEvent: OutboxDrainedEvent | undefined;
  let deliveryId = "";

  async function deliveriesForEvent(eventId: string) {
    const db = dbOrThrow();
    const rows = await db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.organizationId, orgId));
    return rows.filter((r) => r.payload["outboxEventId"] === eventId);
  }

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (orgId) {
        await db.delete(webhookDeliveries).where(eq(webhookDeliveries.organizationId, orgId));
        await db.delete(webhookEndpoints).where(eq(webhookEndpoints.organizationId, orgId));
        await db.delete(outboxEvents).where(eq(outboxEvents.organizationId, orgId));
      }
      if (userId) {
        await db.delete(auditEvents).where(eq(auditEvents.actor, userId));
      }
      if (orgId) {
        await db.delete(organizationMembers).where(eq(organizationMembers.organizationId, orgId));
        await db.delete(organizations).where(eq(organizations.id, orgId));
      }
      if (userId) {
        await db.delete(users).where(eq(users.id, userId));
      }
    }
    await closeDb();
  });

  it("setup: user, org+owner, webhook endpoint subscribed to version.published", async () => {
    const db = dbOrThrow();
    const [user] = await db
      .insert(users)
      .values({
        email: `d13-outbox-consumer-${stamp}@example.invalid`,
        name: "D13 Outbox Consumer",
        passwordHash: hashPassword("correct-horse-battery"),
      })
      .returning({ id: users.id });
    if (!user) throw new Error("user insert failed");
    userId = user.id;

    const [org] = await db
      .insert(organizations)
      .values({ slug: `d13-outbox-org-${stamp}`, name: `D13 Outbox Org ${stamp}`, createdBy: user.id })
      .returning({ id: organizations.id });
    if (!org) throw new Error("org insert failed");
    orgId = org.id;
    await db.insert(organizationMembers).values({ organizationId: org.id, userId: user.id, role: "owner" });

    const endpoint = await svcCreateEndpoint(db, {
      orgId,
      actorId: userId,
      url: "https://hooks.example.com/outbox-consumer",
      events: ["version.published"],
      resolver: fakeResolver,
    });
    endpointId = endpoint.id;
    endpointSecret = endpoint.secret;
    expect(endpointId).toBeTruthy();
    expect(endpointSecret.length).toBeGreaterThanOrEqual(32);
  }, T);

  it("emit version.published -> drainOutbox -> consume enqueues exactly 1 delivery per endpoint", async () => {
    const db = dbOrThrow();
    // Clean slate (global queue) so the drain below is exact, mirroring
    // the d13Chaos outbox test.
    for (let i = 0; i < 5; i += 1) {
      const drained = await drainOutbox(db, { limit: 100 });
      if (drained.delivered === 0) break;
    }

    const aggregateId = randomUUID();
    const ids = await emitOutbox(db, [
      {
        organizationId: orgId,
        aggregateType: "agent_version",
        aggregateId,
        eventType: "version.published",
        payload: { slug: `d13-outbox-agent-${stamp}`, version: "1.0.0" },
      },
    ]);
    const eventId = ids[0]!;
    expect(eventId).toBeTruthy();

    const drained = await drainOutbox(db);
    expect(drained.ids).toContain(eventId);
    publishedEvent = drained.events.find((e) => e.id === eventId);
    expect(publishedEvent).toBeTruthy();
    expect(publishedEvent?.organizationId).toBe(orgId);
    expect(publishedEvent?.eventType).toBe("version.published");
    expect(publishedEvent?.aggregateId).toBe(aggregateId);
    expect(publishedEvent?.payload["version"]).toBe("1.0.0");

    for (const event of drained.events) {
      const result = await consumeEngagementEvent(db, event);
      if (event.id === eventId) {
        expect(result).toMatchObject({ enqueued: 1, ignored: false, deduped: false });
        expect(result.deliveryIds).toHaveLength(1);
        deliveryId = result.deliveryIds[0]!;
      }
    }
    expect(deliveryId).toBeTruthy();

    const deliveries = await deliveriesForEvent(eventId);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.endpointId).toBe(endpointId);
    expect(deliveries[0]?.payload["outboxEventId"]).toBe(eventId);
    expect(deliveries[0]?.status).toBe("pending");
  }, T);

  it("replay: consuming the same event again dedupes (still 1 delivery)", async () => {
    const db = dbOrThrow();
    if (!publishedEvent) throw new Error("publishedEvent missing (previous test failed)");

    const replayed = await consumeEngagementEvent(db, publishedEvent);
    expect(replayed).toMatchObject({ enqueued: 0, deliveryIds: [], ignored: false, deduped: true });

    const deliveries = await deliveriesForEvent(publishedEvent.id);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.id).toBe(deliveryId);
  }, T);

  it("deliverPendingWebhooks delivers the outbox delivery with a valid signature", async () => {
    const db = dbOrThrow();
    if (!publishedEvent) throw new Error("publishedEvent missing (previous test failed)");

    const captured: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const captureFetch: WebhookFetchFn = async (u, init) => {
      captured.push({ url: u, headers: init.headers, body: init.body });
      return { status: 200, body: "ok" };
    };

    const delivered = await deliverPendingWebhooks(db, {
      deliveryId,
      fetchFn: captureFetch,
      resolver: fakeResolver,
      random: () => 0.5,
    });
    expect(delivered).toMatchObject({ attempted: 1, delivered: 1, failed: 0, dead: 0 });
    expect(captured).toHaveLength(1);
    const hit = captured[0]!;
    expect(hit.url).toBe("https://hooks.example.com/outbox-consumer");
    const signature = hit.headers["x-agentstore-signature"] ?? "";
    expect(signature).toMatch(/^sha256=/);
    expect(verifyWebhookSignature(endpointSecret, hit.body, signature)).toBe(true);
    const parsed = JSON.parse(hit.body) as {
      event_type: string;
      data: { outboxEventId: string };
      delivery_id: string;
    };
    expect(parsed.event_type).toBe("version.published");
    expect(parsed.data.outboxEventId).toBe(publishedEvent.id);
    expect(parsed.delivery_id).toBe(deliveryId);
  }, T);

  it("unknown event type: no deliveries, no throw (emit -> drain -> consume)", async () => {
    const db = dbOrThrow();
    const before = await db
      .select({ id: webhookDeliveries.id })
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.organizationId, orgId));

    const ids = await emitOutbox(db, [
      {
        organizationId: orgId,
        aggregateType: "agent_version",
        aggregateId: randomUUID(),
        eventType: "version.unknown_for_outbox_consumer_test",
        payload: { slug: "ignored" },
      },
    ]);
    const drained = await drainOutbox(db);
    const unknown = drained.events.find((e) => e.id === ids[0]);
    expect(unknown).toBeTruthy();

    const result = await consumeEngagementEvent(db, unknown!);
    expect(result).toMatchObject({ enqueued: 0, deliveryIds: [], ignored: true, deduped: false });

    // Direct synthetic unknown events are likewise ignored.
    const direct = await consumeEngagementEvent(db, {
      organizationId: orgId,
      eventType: "something.else",
      payload: {},
    });
    expect(direct).toMatchObject({ enqueued: 0, ignored: true });

    const after = await db
      .select({ id: webhookDeliveries.id })
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.organizationId, orgId));
    expect(after).toHaveLength(before.length);
  }, T);
});
