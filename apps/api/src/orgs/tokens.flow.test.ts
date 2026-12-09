import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { eq, inArray } from "drizzle-orm";
import { closeDb, getDb } from "../db/client.js";
import {
  apiTokens,
  auditEvents,
  organizationMembers,
  organizations,
  sessions,
  users,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";
import { registerDevTokenRoutes } from "../routes/devTokens.js";
import { OrgError } from "./service.js";
import { listTokens, mintToken, revokeToken, verifyToken } from "./tokens.js";

/**
 * D1b scoped API tokens (live DB, service + route level). Routes are
 * not yet registered in index.ts, so the HTTP smoke runs on a bare
 * Fastify app with only the cookie plugin + registerDevTokenRoutes.
 * Skipped when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

interface FixtureUser {
  id: string;
  email: string;
  cookie: string;
}

describeDb("D1b API tokens (live DB)", () => {
  const stamp = Date.now();
  let seq = 0;
  let app: FastifyInstance | undefined;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];

  let owner: FixtureUser;
  let admin: FixtureUser;
  let reader: FixtureUser;
  let outsider: FixtureUser;
  let orgId: string;
  let org2Id: string;

  // Shared minted tokens across sequential tests.
  let mintedId = "";
  let mintedPlaintext = "";
  let mintedHash = "";
  let expiringPlaintext = "";

  function nextEmail(tag: string): string {
    seq += 1;
    return `d1btok-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(tag: string): Promise<FixtureUser> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({ email, name: `D1b Token ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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

  async function makeOrg(name: string): Promise<string> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    seq += 1;
    const [org] = await db
      .insert(organizations)
      .values({ slug: `d1b-tok-${stamp}-${seq}`, name, createdBy: owner.id })
      .returning({ id: organizations.id });
    if (!org) throw new Error("org insert failed");
    orgIds.push(org.id);
    return org.id;
  }

  beforeAll(async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    owner = await makeUser("owner");
    admin = await makeUser("admin");
    reader = await makeUser("reader");
    outsider = await makeUser("outsider");
    orgId = await makeOrg(`D1b Tokens ${stamp}`);
    org2Id = await makeOrg(`D1b Tokens Cross ${stamp}`);
    await db.insert(organizationMembers).values([
      { organizationId: orgId, userId: owner.id, role: "owner" },
      { organizationId: orgId, userId: admin.id, role: "admin" },
      { organizationId: orgId, userId: reader.id, role: "readonly" },
      { organizationId: org2Id, userId: owner.id, role: "owner" },
    ]);
    // Bare app: cookie plugin + token routes only (index.ts wiring is
    // the coordinator's follow-up, not this task).
    app = Fastify({ logger: false });
    await app.register(cookie);
    registerDevTokenRoutes(app, url);
    await app.ready();
  });

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        await db.delete(apiTokens).where(inArray(apiTokens.organizationId, orgIds));
        await db.delete(organizationMembers).where(inArray(organizationMembers.organizationId, orgIds));
        await db.delete(organizations).where(inArray(organizations.id, orgIds));
      }
      if (emails.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.actor, emails));
      }
      if (userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app?.close();
    await closeDb();
  });

  it("owner mints: hash stored (no plaintext), scopes preserved, default ~90d expiry, plaintext verifies", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const before = Date.now();
    const { token, plaintext } = await mintToken(db, {
      orgId,
      actorId: owner.id,
      actorEmail: owner.email,
      name: "CI token",
      scopes: ["agents:read", "runs:execute"],
    });
    mintedId = token.id;
    mintedPlaintext = plaintext;
    mintedHash = createHash("sha256").update(plaintext).digest("hex");

    expect(plaintext.startsWith("ask_live_")).toBe(true);
    expect(plaintext).toHaveLength("ask_live_".length + 43);
    expect(token.scopes).toEqual(["agents:read", "runs:execute"]);
    expect(token.createdBy).toBe(owner.id);
    expect(token.organizationId).toBe(orgId);
    expect("tokenHash" in token).toBe(false);
    expect("token" in token).toBe(false);

    const ttlMs = token.expiresAt.getTime() - before;
    expect(ttlMs).toBeGreaterThan(89 * 24 * 60 * 60 * 1000);
    expect(ttlMs).toBeLessThan(91 * 24 * 60 * 60 * 1000);

    const [row] = await db.select().from(apiTokens).where(eq(apiTokens.id, token.id));
    if (!row) throw new Error("api_tokens row missing");
    expect(row.tokenHash).toBe(mintedHash);
    expect(row.tokenHash).not.toContain(plaintext);

    const verified = await verifyToken(db, plaintext);
    expect(verified).toEqual({
      tokenId: token.id,
      organizationId: orgId,
      scopes: ["agents:read", "runs:execute"],
      createdBy: owner.id,
    });

    // Best-effort last_used_at was stamped by verification.
    const [used] = await db.select().from(apiTokens).where(eq(apiTokens.id, token.id));
    expect(used?.lastUsedAt).not.toBeNull();

    // Audit row carries tokenId + scopes only — never hash/plaintext.
    const audits = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.actor, owner.email));
    const mintAudit = audits.find((a) => a.action === "organization.token_minted");
    expect(mintAudit).toBeTruthy();
    const auditText = JSON.stringify(mintAudit?.inputSummary ?? {});
    expect(auditText).toContain(token.id);
    expect(auditText).not.toContain(plaintext);
    expect(auditText).not.toContain(mintedHash);
  });

  it("admin and readonly members cannot mint (403); non-member gets 404 for mint and list", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await expect(
      mintToken(db, { orgId, actorId: admin.id, actorEmail: admin.email, name: "nope", scopes: ["agents:read"] }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      mintToken(db, { orgId, actorId: reader.id, actorEmail: reader.email, name: "nope", scopes: ["agents:read"] }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      mintToken(db, { orgId, actorId: outsider.id, actorEmail: outsider.email, name: "nope", scopes: ["agents:read"] }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(listTokens(db, { orgId, actorId: outsider.id })).rejects.toMatchObject({ status: 404 });
  });

  it("unknown/empty scopes and bad expiry are 422 validation_failed with fields", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const badScope = mintToken(db, {
      orgId,
      actorId: owner.id,
      actorEmail: owner.email,
      name: "bad scope",
      scopes: ["billing:admin"],
    });
    await expect(badScope).rejects.toMatchObject({ status: 422, code: "validation_failed" });
    const err = await badScope.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OrgError);
    expect((err as OrgError).fields?.[0]?.path).toBe("scopes");

    await expect(
      mintToken(db, { orgId, actorId: owner.id, actorEmail: owner.email, name: "empty", scopes: [] }),
    ).rejects.toMatchObject({ status: 422 });

    await expect(
      mintToken(db, {
        orgId,
        actorId: owner.id,
        actorEmail: owner.email,
        name: "too long-lived",
        scopes: ["agents:read"],
        expiresAt: new Date(Date.now() + 366 * 24 * 60 * 60 * 1000),
      }),
    ).rejects.toMatchObject({ status: 422 });

    await expect(
      mintToken(db, {
        orgId,
        actorId: owner.id,
        actorEmail: owner.email,
        name: "past expiry",
        scopes: ["agents:read"],
        expiresAt: new Date(Date.now() - 1000),
      }),
    ).rejects.toMatchObject({ status: 422 });

    // An explicit in-range expiry is honored.
    const within = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const ok = await mintToken(db, {
      orgId,
      actorId: owner.id,
      actorEmail: owner.email,
      name: "short-lived",
      scopes: ["analytics:read"],
      expiresAt: within,
    });
    expiringPlaintext = ok.plaintext;
    expect(Math.abs(ok.token.expiresAt.getTime() - within.getTime())).toBeLessThan(5000);
  });

  it("verifyToken: unknown or garbage plaintext → null; expired token → null", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    expect(await verifyToken(db, "ask_live_does-not-exist")).toBeNull();
    expect(await verifyToken(db, "")).toBeNull();
    expect(await verifyToken(db, expiringPlaintext)).not.toBeNull();

    // Force the short-lived token into the past.
    const hash = createHash("sha256").update(expiringPlaintext).digest("hex");
    await db.update(apiTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(apiTokens.tokenHash, hash));
    expect(await verifyToken(db, expiringPlaintext)).toBeNull();
  });

  it("listTokens: metadata only — no hash, no plaintext, no token field", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const page = await listTokens(db, { orgId, actorId: reader.id });
    expect(page.items.length).toBeGreaterThanOrEqual(2);
    const text = JSON.stringify(page);
    expect(text).not.toContain(mintedPlaintext);
    expect(text).not.toContain(mintedHash);
    for (const item of page.items) {
      expect("tokenHash" in item).toBe(false);
      expect("token" in item).toBe(false);
    }
    const mine = page.items.find((i) => i.id === mintedId);
    expect(mine?.name).toBe("CI token");
    expect(mine?.lastUsedAt).not.toBeNull();
  });

  it("revoke: owner-only, idempotent, verifyToken → null afterwards; cross-org revoke → 404", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    await expect(
      revokeToken(db, { orgId, actorId: admin.id, actorEmail: admin.email, tokenId: mintedId }),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org: owner of org2 cannot revoke an org1 token via org2.
    await expect(
      revokeToken(db, { orgId: org2Id, actorId: owner.id, actorEmail: owner.email, tokenId: mintedId }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await verifyToken(db, mintedPlaintext)).not.toBeNull();

    const revoked = await revokeToken(db, {
      orgId,
      actorId: owner.id,
      actorEmail: owner.email,
      tokenId: mintedId,
    });
    expect(revoked.revokedAt).not.toBeNull();
    expect(await verifyToken(db, mintedPlaintext)).toBeNull();

    // Idempotent: second revoke returns the row, no error.
    const again = await revokeToken(db, {
      orgId,
      actorId: owner.id,
      actorEmail: owner.email,
      tokenId: mintedId,
    });
    expect(again.id).toBe(mintedId);
    expect(again.revokedAt?.getTime()).toBe(revoked.revokedAt?.getTime());

    const audits = await db.select().from(auditEvents).where(eq(auditEvents.actor, owner.email));
    const revokeAudits = audits.filter((a) => a.action === "organization.token_revoked");
    expect(revokeAudits).toHaveLength(1);
    const auditText = JSON.stringify(revokeAudits[0]?.inputSummary ?? {});
    expect(auditText).not.toContain(mintedPlaintext);
    expect(auditText).not.toContain(mintedHash);

    await expect(
      revokeToken(db, {
        orgId,
        actorId: owner.id,
        actorEmail: owner.email,
        tokenId: "00000000-0000-0000-0000-000000000000",
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("routes: unauth 401, owner POST 201 plaintext once, list hides secrets, DELETE 204 empty + idempotent, unknown 404", async () => {
    if (!app) throw new Error("route app missing");
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const H = (cookie: string) => ({ cookie });

    const unauth = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgId}/tokens`,
      payload: { name: "route", scopes: ["agents:read"] },
    });
    expect(unauth.statusCode).toBe(401);

    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgId}/tokens`,
      headers: { ...H(owner.cookie), "idempotency-key": "d1b-route-key-1" },
      payload: { name: "route token", scopes: ["agents:read", "audit:read"] },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json() as {
      id: string;
      name: string;
      scopes: string[];
      expiresAt: string;
      createdAt: string;
      token: string;
    };
    expect(createdBody.token.startsWith("ask_live_")).toBe(true);
    expect(createdBody.name).toBe("route token");
    expect(createdBody.scopes).toEqual(["agents:read", "audit:read"]);
    expect("tokenHash" in createdBody).toBe(false);
    expect(await verifyToken(db, createdBody.token)).not.toBeNull();

    // Idempotency-Key replay: same response, no second token minted.
    const replay = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgId}/tokens`,
      headers: { ...H(owner.cookie), "idempotency-key": "d1b-route-key-1" },
      payload: { name: "route token", scopes: ["agents:read", "audit:read"] },
    });
    expect(replay.statusCode).toBe(201);
    expect((replay.json() as { id: string }).id).toBe(createdBody.id);
    expect(replay.headers["idempotency-replayed"]).toBe("true");

    // Admin cannot mint over HTTP either.
    const adminMint = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgId}/tokens`,
      headers: H(admin.cookie),
      payload: { name: "admin token", scopes: ["agents:read"] },
    });
    expect(adminMint.statusCode).toBe(403);
    expect(adminMint.json()).toMatchObject({ code: "forbidden" });

    // Unknown scope over HTTP → 422 problem+json.
    const badScope = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgId}/tokens`,
      headers: H(owner.cookie),
      payload: { name: "bad", scopes: ["billing:admin"] },
    });
    expect(badScope.statusCode).toBe(422);
    expect(badScope.json()).toMatchObject({ code: "validation_failed" });

    const routeHash = createHash("sha256").update(createdBody.token).digest("hex");
    const list = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgId}/tokens`,
      headers: H(owner.cookie),
    });
    expect(list.statusCode).toBe(200);
    expect(list.payload).not.toContain(createdBody.token);
    expect(list.payload).not.toContain(routeHash);
    const listBody = list.json() as {
      items: Array<Record<string, unknown>>;
      nextCursor: string | null;
      hasMore: boolean;
    };
    const listed = listBody.items.find((i) => i.id === createdBody.id);
    expect(listed).toBeTruthy();
    expect("token" in (listed ?? {})).toBe(false);
    expect("tokenHash" in (listed ?? {})).toBe(false);

    const outsiderList = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgId}/tokens`,
      headers: H(outsider.cookie),
    });
    expect(outsiderList.statusCode).toBe(404);

    const del = await app.inject({
      method: "DELETE",
      url: `/dev/v1/organizations/${orgId}/tokens/${createdBody.id}`,
      headers: H(owner.cookie),
    });
    expect(del.statusCode).toBe(204);
    expect(del.payload).toBe("");
    expect(await verifyToken(db, createdBody.token)).toBeNull();

    const delAgain = await app.inject({
      method: "DELETE",
      url: `/dev/v1/organizations/${orgId}/tokens/${createdBody.id}`,
      headers: H(owner.cookie),
    });
    expect(delAgain.statusCode).toBe(204);

    const delUnknown = await app.inject({
      method: "DELETE",
      url: `/dev/v1/organizations/${orgId}/tokens/00000000-0000-0000-0000-000000000000`,
      headers: H(owner.cookie),
    });
    expect(delUnknown.statusCode).toBe(404);
    expect(delUnknown.json()).toMatchObject({ code: "not_found" });
  });
});
