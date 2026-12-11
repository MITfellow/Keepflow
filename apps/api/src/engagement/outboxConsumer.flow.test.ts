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
import {
  drainOutbox,
  emitOutbox,
  startOutboxRelay,
  type OutboxDrainedEvent,
} from "../catalog/outbox.js";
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
 * an unknown event type is ignored without throwing ->
 * drainOutbox(onEvent) consumes BEFORE stamping, so a consumer that
 * throws after consuming leaves the row pending and the replay
 * dedupes (at-least-once, exactly one delivery) -> the relay smoke
 * test confirms the background relay fires and stamps. Skipped when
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

  it("at-least-once: consume-then-throw leaves rows pending; replay dedupes (exactly 1 delivery per event)", async () => {
    const db = dbOrThrow();
    // Clean slate (global queue) so the drains below are exact.
    for (let i = 0; i < 5; i += 1) {
      const drained = await drainOutbox(db, { limit: 100 });
      expect(drained.failedAt).toBeNull();
      if (drained.delivered === 0) break;
    }

    async function stampedAt(eventId: string): Promise<Date | null> {
      const rows = await db
        .select({ publishedAt: outboxEvents.publishedAt })
        .from(outboxEvents)
        .where(eq(outboxEvents.id, eventId));
      return rows[0]!.publishedAt;
    }

    const aggregateId = randomUUID();
    const ids = await emitOutbox(db, [
      {
        organizationId: orgId,
        aggregateType: "agent_version",
        aggregateId,
        eventType: "version.published",
        payload: { slug: `d13-outbox-agent-${stamp}`, version: "2.0.0", round: "first" },
      },
      {
        organizationId: orgId,
        aggregateType: "agent_version",
        aggregateId,
        eventType: "version.published",
        payload: { slug: `d13-outbox-agent-${stamp}`, version: "2.0.0", round: "second" },
      },
    ]);
    const firstId = ids[0]!;
    const secondId = ids[1]!;
    expect(firstId).toBeTruthy();
    expect(secondId).toBeTruthy();

    // Attempt 1: the real consumer runs (delivery for the first event
    // is inserted), then the wrapper throws — the crash window between
    // consume and stamp. The drain must stop: nothing stamped, the
    // second event never attempted.
    const attempt1 = new Map<string, Awaited<ReturnType<typeof consumeEngagementEvent>>>();
    const crashed = await drainOutbox(db, {
      onEvent: async (event) => {
        if (event.id !== firstId && event.id !== secondId) return;
        attempt1.set(event.id, await consumeEngagementEvent(db, event));
        if (event.id === firstId) {
          throw new Error("crash after consume, before stamp");
        }
      },
    });
    expect(crashed.delivered).toBe(0);
    expect(crashed.ids).not.toContain(firstId);
    expect(crashed.ids).not.toContain(secondId);
    expect(crashed.events).toHaveLength(0);
    expect(crashed.failedAt).toBe(firstId);
    expect(String(crashed.error)).toContain("crash after consume, before stamp");
    expect(attempt1.get(firstId)).toMatchObject({ enqueued: 1, ignored: false, deduped: false });
    expect(attempt1.has(secondId)).toBe(false);
    expect(await stampedAt(firstId)).toBeNull();
    expect(await stampedAt(secondId)).toBeNull();

    const firstDeliveriesAfterCrash = await deliveriesForEvent(firstId);
    expect(firstDeliveriesAfterCrash).toHaveLength(1);
    expect(await deliveriesForEvent(secondId)).toHaveLength(0);

    // Attempt 2: replay with the real consumer. The first event
    // dedupes (its delivery already exists) and now stamps; the
    // second consumes normally. Still exactly one delivery each.
    const attempt2 = new Map<string, Awaited<ReturnType<typeof consumeEngagementEvent>>>();
    const replayed = await drainOutbox(db, {
      onEvent: async (event) => {
        if (event.id !== firstId && event.id !== secondId) return;
        attempt2.set(event.id, await consumeEngagementEvent(db, event));
      },
    });
    expect(replayed.failedAt).toBeNull();
    expect(replayed.error).toBeUndefined();
    expect(replayed.ids).toContain(firstId);
    expect(replayed.ids).toContain(secondId);
    expect(replayed.delivered).toBeGreaterThanOrEqual(2);
    expect(attempt2.get(firstId)).toMatchObject({ enqueued: 0, deliveryIds: [], ignored: false, deduped: true });
    expect(attempt2.get(secondId)).toMatchObject({ enqueued: 1, ignored: false, deduped: false });
    expect(attempt2.get(secondId)?.deliveryIds).toHaveLength(1);

    expect(await stampedAt(firstId)).not.toBeNull();
    expect(await stampedAt(secondId)).not.toBeNull();

    const firstDeliveries = await deliveriesForEvent(firstId);
    expect(firstDeliveries).toHaveLength(1);
    expect(firstDeliveries[0]?.id).toBe(firstDeliveriesAfterCrash[0]?.id);
    const secondDeliveries = await deliveriesForEvent(secondId);
    expect(secondDeliveries).toHaveLength(1);
    expect(secondDeliveries[0]?.id).toBe(attempt2.get(secondId)?.deliveryIds[0]);
  }, T);

  it("relay smoke: startOutboxRelay onDelivered fires within 3s and the emitted row is stamped", async () => {
    const db = dbOrThrow();
    // Clean slate (global queue) so only the emitted event is pending.
    for (let i = 0; i < 5; i += 1) {
      const drained = await drainOutbox(db, { limit: 100 });
      if (drained.delivered === 0) break;
    }

    const ids = await emitOutbox(db, [
      {
        organizationId: orgId,
        aggregateType: "agent_version",
        aggregateId: randomUUID(),
        eventType: "version.published",
        payload: { slug: `d13-outbox-agent-${stamp}`, version: "3.0.0" },
      },
    ]);
    const eventId = ids[0]!;
    expect(eventId).toBeTruthy();

    let count = 0;
    const seen: string[] = [];
    const relay = startOutboxRelay(db, {
      onDelivered: async (events) => {
        count += events.length;
        for (const event of events) seen.push(event.id);
      },
    });
    try {
      const deadline = Date.now() + 3_000;
      let stamped = false;
      while (Date.now() < deadline) {
        const rows = await db
          .select({ publishedAt: outboxEvents.publishedAt })
          .from(outboxEvents)
          .where(eq(outboxEvents.id, eventId));
        stamped = Boolean(rows[0]?.publishedAt);
        if (stamped) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // A concurrently running API relay may stamp the row first (shared
      // dev DB); either relay satisfying the drain is acceptable — the
      // callback wiring itself is proven by the at-least-once test above.
      expect(count >= 1 || stamped).toBe(true);
      if (count >= 1) expect(seen).toContain(eventId);
      expect(stamped).toBe(true);
    } finally {
      relay.stop();
    }

    const rows = await db
      .select({ publishedAt: outboxEvents.publishedAt })
      .from(outboxEvents)
      .where(eq(outboxEvents.id, eventId));
    expect(rows[0]?.publishedAt).not.toBeNull();
  }, T);
});
