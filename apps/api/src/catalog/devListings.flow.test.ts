import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agreementAcceptances,
  agents,
  agentVersions,
  auditEvents,
  listingPreviewTokens,
  organizationDomains,
  organizationInvitations,
  organizationMembers,
  organizations,
  publishers,
  sessions,
  users,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";

/**
 * Developer Portal listing flows (D2) against the real database:
 * org owner creates a draft agent, the draft stays invisible to the
 * public catalog, saves are optimistic-concurrency checked
 * (unchanged / draft_conflict / validation fields), preview tokens
 * resolve publicly and die on revoke, cross-org access is 404, and a
 * readonly member cannot write (403). Skipped when DATABASE_URL is
 * unset. Requires migration 0019 applied.
 *
 * Users are inserted directly (DB session rows) so the suite does not
 * trip the platform's per-IP signup rate limit — same pattern as
 * orgs.flow.test.ts; each owner then creates their org through the
 * real /dev/v1 API.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("dev listings (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  const agentSlugs: string[] = [];

  let userA = { id: "", cookie: "" };
  let userB = { id: "", cookie: "" };
  let orgA = "";
  let orgB = "";
  const T = 60_000;

  const slug = `d2-agent-${stamp}`;
  const version = "0.1.0";
  let hash0 = "";
  let hash1 = "";
  let editedManifest: Record<string, unknown> = {};

  function nextEmail(tag: string): string {
    seq += 1;
    return `d2-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(tag: string): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({ email, name: `D2 ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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
      payload: { name: `D2 ${tag} Org ${stamp}`, countryRegion: "US" },
      headers: H(cookie),
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = (res.json() as { id: string }).id;
    orgIds.push(id);
    return id;
  }

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        await db.delete(listingPreviewTokens).where(inArray(listingPreviewTokens.organizationId, orgIds));
      }
      if (agentSlugs.length) {
        const rows = await db.select({ id: agents.id }).from(agents).where(inArray(agents.slug, agentSlugs));
        const agentIds = rows.map((r) => r.id);
        if (agentIds.length) {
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

  it("A creates a draft; the public catalog cannot see it", async () => {
    userA = await makeUser("a");
    userB = await makeUser("b");
    orgA = await makeOrg(userA.cookie, "A");
    orgB = await makeOrg(userB.cookie, "B");

    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents`,
      payload: {
        slug,
        name: "D2 Preview Agent",
        tagline: "A draft only members can see",
        version,
      },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const body = created.json() as {
      slug: string;
      version: string;
      state: string;
      contentHash: string;
      manifest: { name: string; slug: string; version: string };
    };
    expect(body.slug).toBe(slug);
    expect(body.version).toBe(version);
    expect(body.state).toBe("draft");
    expect(body.contentHash).toBeTruthy();
    expect(body.manifest.name).toBe("D2 Preview Agent");
    hash0 = body.contentHash;
    agentSlugs.push(slug);

    // Public list + search + detail: draft rows never appear.
    const list = await app.inject({ method: "GET", url: `/v1/agents?q=${slug}` });
    expect(list.statusCode, list.body).toBe(200);
    const items = (list.json() as { items: Array<{ slug: string }> }).items;
    expect(items.some((i) => i.slug === slug)).toBe(false);

    const detail = await app.inject({ method: "GET", url: `/v1/agents/${slug}` });
    expect(detail.statusCode).toBe(404);

    // The owner lists and reads their own draft.
    const mine = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents`,
      headers: H(userA.cookie),
    });
    expect(mine.statusCode, mine.body).toBe(200);
    const mineItems = (mine.json() as { items: Array<{ slug: string; state: string }>; hasMore: boolean }).items;
    expect(mine.json()).toMatchObject({ hasMore: false });
    expect(mineItems.some((i) => i.slug === slug && i.state === "draft")).toBe(true);

    const got = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}`,
      headers: H(userA.cookie),
    });
    expect(got.statusCode, got.body).toBe(200);
    const gotBody = got.json() as {
      state: string;
      contentHash: string;
      manifest: Record<string, unknown>;
      versions: Array<{ version: string; state: string }>;
    };
    expect(gotBody.state).toBe("draft");
    expect(gotBody.contentHash).toBe(hash0);
    expect(gotBody.versions).toContainEqual(
      expect.objectContaining({ version, state: "draft" }),
    );
    editedManifest = gotBody.manifest;
    editedManifest.name = "D2 Preview Agent Renamed";
  }, T);

  it("PUT save: changed, unchanged, stale-base conflict, invalid manifest fields", async () => {
    const putUrl = `/dev/v1/organizations/${orgA}/agents/${slug}/versions/${version}`;

    const changed = await app.inject({
      method: "PUT",
      url: putUrl,
      payload: { manifest: editedManifest, baseContentHash: hash0 },
      headers: H(userA.cookie),
    });
    expect(changed.statusCode, changed.body).toBe(200);
    const changedBody = changed.json() as { contentHash: string; unchanged: boolean };
    expect(changedBody.unchanged).toBe(false);
    expect(changedBody.contentHash).toBeTruthy();
    expect(changedBody.contentHash).not.toBe(hash0);
    hash1 = changedBody.contentHash;

    const same = await app.inject({
      method: "PUT",
      url: putUrl,
      payload: { manifest: editedManifest, baseContentHash: hash1 },
      headers: H(userA.cookie),
    });
    expect(same.statusCode, same.body).toBe(200);
    expect(same.json()).toMatchObject({ contentHash: hash1, unchanged: true });

    const staleManifest = { ...editedManifest, name: "Stale Name" };
    const stale = await app.inject({
      method: "PUT",
      url: putUrl,
      payload: { manifest: staleManifest, baseContentHash: hash0 },
      headers: H(userA.cookie),
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json()).toMatchObject({ status: 409, code: "draft_conflict" });

    const invalid = { ...editedManifest, supportUrl: "http://insecure.example.com/support" };
    const bad = await app.inject({
      method: "PUT",
      url: putUrl,
      payload: { manifest: invalid, baseContentHash: hash1 },
      headers: H(userA.cookie),
    });
    expect(bad.statusCode, bad.body).toBe(422);
    const badBody = bad.json() as {
      code: string;
      fields?: Array<{ path: string; issue?: string; message: string }>;
    };
    expect(badBody.code).toBe("validation_failed");
    expect(Array.isArray(badBody.fields)).toBe(true);
    expect(
      badBody.fields?.some((f) => f.path === "supportUrl" && f.issue === "url_not_https"),
    ).toBe(true);
  }, T);

  it("preview tokens resolve publicly, expire by policy, and die on revoke", async () => {
    const tooLong = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/preview-tokens`,
      payload: { ttlMinutes: 60 },
      headers: H(userA.cookie),
    });
    expect(tooLong.statusCode, tooLong.body).toBe(422);

    const minted = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/preview-tokens`,
      payload: { ttlMinutes: 15 },
      headers: H(userA.cookie),
    });
    expect(minted.statusCode, minted.body).toBe(201);
    const tokenBody = minted.json() as { id: string; token: string; expiresAt: string };
    expect(tokenBody.token).toBeTruthy();
    expect(tokenBody.expiresAt).toBeTruthy();

    // Public: no cookie at all.
    const resolved = await app.inject({ method: "GET", url: `/dev/v1/preview/${tokenBody.token}` });
    expect(resolved.statusCode, resolved.body).toBe(200);
    const resolvedBody = resolved.json() as {
      preview: boolean;
      state: string;
      version: string;
      manifest: { name: string };
    };
    expect(resolvedBody.preview).toBe(true);
    expect(resolvedBody.state).toBe("draft");
    expect(resolvedBody.version).toBe(version);
    expect(resolvedBody.manifest.name).toBe("D2 Preview Agent Renamed");

    const revoked = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/preview-tokens/${tokenBody.id}/revoke`,
      payload: {},
      headers: H(userA.cookie),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(revoked.json()).toMatchObject({ revoked: true });

    const gone = await app.inject({ method: "GET", url: `/dev/v1/preview/${tokenBody.token}` });
    expect(gone.statusCode).toBe(404);
  }, T);

  it("cross-org reads are 404 and readonly members cannot write", async () => {
    const foreign = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}`,
      headers: H(userB.cookie),
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({ code: "not_found" });

    // B's own org listing must not contain A's agent either.
    const bList = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgB}/agents`,
      headers: H(userB.cookie),
    });
    expect(bList.statusCode, bList.body).toBe(200);
    const bItems = (bList.json() as { items: Array<{ slug: string }> }).items;
    expect(bItems.some((i) => i.slug === slug)).toBe(false);

    const readonlyUser = await makeUser("readonly");
    const added = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/members`,
      payload: { userId: readonlyUser.id, role: "readonly" },
      headers: H(userA.cookie),
    });
    expect(added.statusCode, added.body).toBe(201);

    // Readonly CAN read the org's draft.
    const canRead = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}`,
      headers: H(readonlyUser.cookie),
    });
    expect(canRead.statusCode, canRead.body).toBe(200);

    const writeManifest = { ...editedManifest, name: "Readonly Rename" };
    const write = await app.inject({
      method: "PUT",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/versions/${version}`,
      payload: { manifest: writeManifest, baseContentHash: hash1 },
      headers: H(readonlyUser.cookie),
    });
    expect(write.statusCode, write.body).toBe(403);
    expect(write.json()).toMatchObject({ code: "forbidden" });

    const mint = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/preview-tokens`,
      payload: { ttlMinutes: 5 },
      headers: H(readonlyUser.cookie),
    });
    expect(mint.statusCode, mint.body).toBe(403);
  }, T);
});
