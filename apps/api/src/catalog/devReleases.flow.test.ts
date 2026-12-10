import { afterAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { strToU8, zipSync } from "fflate";
import { asc, eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agentFiles,
  agents,
  agentVersions,
  agreementAcceptances,
  auditEvents,
  listingPreviewTokens,
  organizationDomains,
  organizationInvitations,
  organizationMembers,
  organizations,
  orgSigningKeys,
  outboxEvents,
  publishers,
  sessions,
  uploadSessions,
  users,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";
import { drainOutbox } from "./outbox.js";
import { deleteUploadFiles } from "./uploads.js";
import { generateSigningKeyPair, signManifest } from "./signing.js";

/**
 * Developer Portal release flows (D3) against the real database:
 * org owner registers an Ed25519 signing key, creates a D2 draft,
 * uploads a split ZIP (2 parts) through a multipart session, and
 * completes it with a signed manifest → 201, version submitted, four
 * outbox events (validated/scanned/signed/stored). Draining is
 * idempotent; resubmitting identical content is 200 unchanged with
 * no new events; a tampered manifest fails signature verification
 * (422, no new version); a traversal ZIP is rejected
 * (422 archive_path_invalid); cross-org completion is 404 and a
 * readonly member cannot create uploads (403); SSE replays the
 * stored events. Skipped when DATABASE_URL is unset. Requires
 * migrations 0019 + 0020 applied.
 *
 * Users are inserted directly (DB session rows) so the suite does
 * not trip the platform's per-IP signup rate limit — same pattern as
 * devListings.flow.test.ts.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("dev releases (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  const agentSlugs: string[] = [];
  const uploadIds: string[] = [];

  let userA = { id: "", cookie: "" };
  let userB = { id: "", cookie: "" };
  let orgA = "";
  const T = 60_000;

  const slug = `d3-agent-${stamp}`;
  const version = "0.1.0";
  const keyPair = generateSigningKeyPair();
  let keyId = "";
  let manifest: Record<string, unknown> = {};
  let releaseId = "";

  function nextEmail(tag: string): string {
    seq += 1;
    return `d3-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(tag: string): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({ email, name: `D3 ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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
      payload: { name: `D3 ${tag} Org ${stamp}`, countryRegion: "US" },
      headers: H(cookie),
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = (res.json() as { id: string }).id;
    orgIds.push(id);
    return id;
  }

  /** Random text (~2 MB, ~4.8 bits/char entropy) so the ZIP exceeds 1 MiB. */
  function bigText(): string {
    const alphabet = "abcdefghijklmnopqrstuvwxyz ";
    const buf = randomBytes(2_000_000);
    const chars: string[] = new Array<string>(buf.length);
    for (let i = 0; i < buf.length; i += 1) {
      chars[i] = alphabet[(buf[i] as number) % alphabet.length] as string;
    }
    return chars.join("");
  }

  /** Create a session and PUT every chunk; returns the session id. */
  async function uploadZip(cookie: string, org: string, bytes: Uint8Array): Promise<string> {
    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${org}/uploads`,
      payload: { filename: "agent.zip", totalSize: bytes.byteLength, partSize: 1024 * 1024 },
      headers: H(cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const session = created.json() as { id: string; partSize: number };
    uploadIds.push(session.id);
    const chunkSize = session.partSize;
    let partNumber = 0;
    for (let off = 0; off < bytes.byteLength; off += chunkSize) {
      partNumber += 1;
      const chunk = Buffer.from(bytes.subarray(off, off + chunkSize));
      const put = await app.inject({
        method: "PUT",
        url: `/dev/v1/organizations/${org}/uploads/${session.id}/parts/${partNumber}`,
        headers: { ...H(cookie), "content-type": "application/octet-stream" },
        payload: chunk,
      });
      expect(put.statusCode, put.body).toBe(200);
      expect(put.json()).toMatchObject({ partNumber });
    }
    return session.id;
  }

  async function versionCount(): Promise<number> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const rows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, slug));
    const agent = rows[0];
    if (!agent) return 0;
    const versions = await db
      .select({ id: agentVersions.id })
      .from(agentVersions)
      .where(eq(agentVersions.agentId, agent.id));
    return versions.length;
  }

  afterAll(async () => {
    for (const id of uploadIds) {
      await deleteUploadFiles(id).catch(() => undefined);
    }
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        await db.delete(outboxEvents).where(inArray(outboxEvents.organizationId, orgIds));
        await db.delete(uploadSessions).where(inArray(uploadSessions.organizationId, orgIds));
        await db.delete(orgSigningKeys).where(inArray(orgSigningKeys.organizationId, orgIds));
        await db.delete(listingPreviewTokens).where(inArray(listingPreviewTokens.organizationId, orgIds));
      }
      if (agentSlugs.length) {
        const rows = await db.select({ id: agents.id }).from(agents).where(inArray(agents.slug, agentSlugs));
        const agentIds = rows.map((r) => r.id);
        if (agentIds.length) {
          const versionRows = await db
            .select({ id: agentVersions.id })
            .from(agentVersions)
            .where(inArray(agentVersions.agentId, agentIds));
          const versionIds = versionRows.map((r) => r.id);
          if (versionIds.length) {
            await db.delete(agentFiles).where(inArray(agentFiles.agentVersionId, versionIds));
          }
          await db.delete(listingPreviewTokens).where(inArray(listingPreviewTokens.agentId, agentIds));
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

  it("registers a signing key, uploads a 2-part ZIP, completes signed → submitted + outbox events", async () => {
    userA = await makeUser("a");
    userB = await makeUser("b");
    orgA = await makeOrg(userA.cookie, "A");
    await makeOrg(userB.cookie, "B");

    const keyRes = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/signing-keys`,
      payload: { label: "D3 test key", publicKeyPem: keyPair.publicKeyPem },
      headers: H(userA.cookie),
    });
    expect(keyRes.statusCode, keyRes.body).toBe(201);
    const keyBody = keyRes.json() as { id: string; keyId: string; fingerprint: string };
    const expectedKeyId = createHash("sha256").update(keyPair.publicKeyPem, "utf8").digest("hex").slice(0, 16);
    expect(keyBody.keyId).toBe(expectedKeyId);
    expect(keyBody.fingerprint).toBe(expectedKeyId);
    keyId = keyBody.keyId;

    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents`,
      payload: { slug, name: "D3 Release Agent", tagline: "Shipped via signed ZIP", version },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    agentSlugs.push(slug);

    const got = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}`,
      headers: H(userA.cookie),
    });
    expect(got.statusCode, got.body).toBe(200);
    const gotBody = got.json() as { state: string; manifest: Record<string, unknown> };
    expect(gotBody.state).toBe("draft");
    manifest = gotBody.manifest;

    const zipBytes = zipSync({
      "agent.json": strToU8(JSON.stringify(manifest)),
      "docs/README.md": strToU8("# D3 release agent\n"),
      "docs/big.txt": strToU8(bigText()),
    });
    expect(zipBytes.byteLength).toBeGreaterThan(1024 * 1024);

    const uploadId = await uploadZip(userA.cookie, orgA, zipBytes);
    const envelope = signManifest(manifest, keyPair.privateKeyPem, keyId);
    const completed = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/uploads/${uploadId}/complete`,
      payload: { envelope },
      headers: H(userA.cookie),
    });
    expect(completed.statusCode, completed.body).toBe(201);
    const body = completed.json() as {
      status: string;
      id: string;
      releaseId: string;
      slug: string;
      version: string;
      state: string;
      contentHash: string;
      filesStored: number;
    };
    expect(body.status).toBe("stored");
    expect(body.state).toBe("submitted");
    expect(body.slug).toBe(slug);
    expect(body.version).toBe(version);
    expect(body.contentHash).toBeTruthy();
    expect(body.filesStored).toBeGreaterThan(0);
    releaseId = body.releaseId || body.id;
    expect(releaseId).toBeTruthy();

    // Outbox: exactly the four lifecycle events for this release.
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const events = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, releaseId))
      .orderBy(asc(outboxEvents.createdAt), asc(outboxEvents.id));
    expect(events.map((e) => e.eventType)).toEqual([
      "release.validated",
      "release.scanned",
      "release.signed",
      "release.stored",
    ]);
    const scanned = events.find((e) => e.eventType === "release.scanned");
    expect(scanned?.payload).toMatchObject({ entryCount: 3 });

    // Drain is idempotent: a second drain never moves published_at.
    await drainOutbox(db);
    const afterFirst = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, releaseId))
      .orderBy(asc(outboxEvents.createdAt), asc(outboxEvents.id));
    expect(afterFirst.every((e) => e.publishedAt !== null)).toBe(true);
    const second = await drainOutbox(db);
    expect(second.ids).not.toContain(releaseId);
    expect(second.ids.filter((id) => afterFirst.some((e) => e.id === id))).toEqual([]);
    const afterSecond = await db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, releaseId))
      .orderBy(asc(outboxEvents.createdAt), asc(outboxEvents.id));
    expect(afterSecond.map((e) => e.publishedAt?.getTime())).toEqual(
      afterFirst.map((e) => e.publishedAt?.getTime()),
    );
  }, T);

  it("resubmitting the same manifest is 200 unchanged with no new events", async () => {
    const envelope = signManifest(manifest, keyPair.privateKeyPem, keyId);
    const res = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/releases`,
      payload: { manifest, envelope },
      headers: H(userA.cookie),
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { status: string; state: string; releaseId: string };
    expect(body.status).toBe("unchanged");
    expect(body.state).toBe("submitted");
    expect(body.releaseId).toBe(releaseId);

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const events = await db
      .select({ id: outboxEvents.id })
      .from(outboxEvents)
      .where(eq(outboxEvents.aggregateId, releaseId));
    expect(events.length).toBe(4);
  }, T);

  it("tampered manifest fails signature verification and creates no version", async () => {
    const before = await versionCount();
    const tampered: Record<string, unknown> = JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>;
    tampered.name = "Tampered Name";
    const zipBytes = zipSync({ "agent.json": strToU8(JSON.stringify(tampered)) });
    const uploadId = await uploadZip(userA.cookie, orgA, zipBytes);
    // Signed over the ORIGINAL manifest, submitted over the tampered one.
    const envelope = signManifest(manifest, keyPair.privateKeyPem, keyId);
    const completed = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/uploads/${uploadId}/complete`,
      payload: { envelope },
      headers: H(userA.cookie),
    });
    expect(completed.statusCode, completed.body).toBe(422);
    expect(completed.json()).toMatchObject({ code: "signature_invalid" });
    expect(await versionCount()).toBe(before);
  }, T);

  it("traversal ZIP is rejected with archive_path_invalid", async () => {
    const before = await versionCount();
    const zipBytes = zipSync({
      "agent.json": strToU8(JSON.stringify(manifest)),
      "../evil.txt": strToU8("evil"),
    });
    const uploadId = await uploadZip(userA.cookie, orgA, zipBytes);
    const envelope = signManifest(manifest, keyPair.privateKeyPem, keyId);
    const completed = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/uploads/${uploadId}/complete`,
      payload: { envelope },
      headers: H(userA.cookie),
    });
    expect(completed.statusCode, completed.body).toBe(422);
    expect(completed.json()).toMatchObject({ code: "archive_path_invalid" });
    expect(await versionCount()).toBe(before);
  }, T);

  it("cross-org completion is 404 and readonly members cannot create uploads", async () => {
    const zipBytes = zipSync({ "agent.json": strToU8(JSON.stringify(manifest)) });
    const uploadId = await uploadZip(userA.cookie, orgA, zipBytes);
    const envelope = signManifest(manifest, keyPair.privateKeyPem, keyId);
    const foreign = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/uploads/${uploadId}/complete`,
      payload: { envelope },
      headers: H(userB.cookie),
    });
    expect(foreign.statusCode, foreign.body).toBe(404);
    expect(foreign.json()).toMatchObject({ code: "not_found" });

    const readonlyUser = await makeUser("readonly");
    const added = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/members`,
      payload: { userId: readonlyUser.id, role: "readonly" },
      headers: H(userA.cookie),
    });
    expect(added.statusCode, added.body).toBe(201);

    const denied = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/uploads`,
      payload: { filename: "agent.zip", totalSize: 1234 },
      headers: H(readonlyUser.cookie),
    });
    expect(denied.statusCode, denied.body).toBe(403);
    expect(denied.json()).toMatchObject({ code: "forbidden" });
  }, T);

  it("release list shows submitted and SSE replays release.stored", async () => {
    const list = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/releases`,
      headers: H(userA.cookie),
    });
    expect(list.statusCode, list.body).toBe(200);
    const items = (list.json() as { items: Array<{ id: string; slug: string; state: string }> }).items;
    const mine = items.find((i) => i.id === releaseId);
    expect(mine?.slug).toBe(slug);
    expect(mine?.state).toBe("submitted");

    const stream = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/releases/${releaseId}/events`,
      headers: H(userA.cookie),
    });
    expect(stream.statusCode, stream.body).toBe(200);
    expect(stream.headers["content-type"]).toContain("text/event-stream");
    expect(stream.body).toContain("release.stored");
    expect(stream.body).toContain("release.validated");
  }, T);
});
