import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agreementAcceptances,
  agreements,
  auditEvents,
  organizationDomains,
  organizationMembers,
  organizations,
  sessions,
  users,
  userTotp,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";
import { totpCode } from "../auth/totp.js";
import { createDbOidcUserStore } from "../routes/devOidc.js";
import { addDomain, verifyDomain } from "./service.js";

/**
 * D1 coordinator wiring (live DB): two-factor HTTP routes backed by
 * the PostgreSQL store (vault envelope at rest, TOTP replay rejection,
 * single-use recovery codes), domain verification service with
 * injected network fakes (DNS success / failure), and agreement
 * list/accept routes (acceptance recorded once, idempotent re-accept,
 * role gate). Skipped when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("D1 wiring: 2FA store, domain verify, agreements (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  const agreementIds: string[] = [];

  function nextEmail(tag: string): string {
    seq += 1;
    return `d1wire-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(tag: string): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({ email, name: `D1 Wire ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        await db.delete(agreementAcceptances).where(inArray(agreementAcceptances.organizationId, orgIds));
        await db.delete(organizationDomains).where(inArray(organizationDomains.organizationId, orgIds));
        await db.delete(organizationMembers).where(inArray(organizationMembers.organizationId, orgIds));
        await db.delete(organizations).where(inArray(organizations.id, orgIds));
      }
      if (agreementIds.length) {
        await db.delete(agreements).where(inArray(agreements.id, agreementIds));
      }
      if (emails.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.actor, emails));
      }
      if (userIds.length) {
        await db.delete(userTotp).where(inArray(userTotp.userId, userIds));
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  it("two-factor: setup → confirm → replay rejected → step-up → recovery single-use; vault envelope at rest", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const user = await makeUser("totp");

    const unauth = await app.inject({
      method: "POST",
      url: "/dev/v1/me/two-factor/setup",
      payload: {},
    });
    expect(unauth.statusCode).toBe(401);

    const setup = await app.inject({
      method: "POST",
      url: "/dev/v1/me/two-factor/setup",
      headers: H(user.cookie),
      payload: {},
    });
    expect(setup.statusCode).toBe(200);
    const setupBody = setup.json() as { secret: string; otpauthUrl: string; recoveryCodes: string[] };
    expect(setupBody.secret.length).toBeGreaterThanOrEqual(16);
    expect(setupBody.otpauthUrl).toContain("otpauth://totp/");
    expect(setupBody.recoveryCodes).toHaveLength(10);

    // At rest: vault envelope (never the plaintext secret), hashes only.
    const [before] = await db.select().from(userTotp).where(eq(userTotp.userId, user.id));
    if (!before?.secretEncrypted) throw new Error("user_totp row missing after setup");
    expect(before.secretEncrypted).not.toContain(setupBody.secret);
    expect(before.recoveryHashes).toHaveLength(10);
    expect(before.verifiedAt).toBeNull();

    // Bad code → 400 problem+json.
    const bad = await app.inject({
      method: "POST",
      url: "/dev/v1/me/two-factor/confirm",
      headers: H(user.cookie),
      payload: { token: "000000" },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ code: "invalid_totp" });

    const code0 = totpCode(setupBody.secret);
    const confirm = await app.inject({
      method: "POST",
      url: "/dev/v1/me/two-factor/confirm",
      headers: H(user.cookie),
      payload: { token: code0 },
    });
    expect(confirm.statusCode).toBe(200);
    expect(confirm.json()).toMatchObject({ verified: true });

    // Replay of the confirm code → rejected.
    const replay = await app.inject({
      method: "POST",
      url: "/dev/v1/me/two-factor/verify",
      headers: H(user.cookie),
      payload: { token: code0 },
    });
    expect(replay.statusCode).toBe(400);

    // Next step's code (within the ±1 window, deterministic) → step-up ok.
    const code1 = totpCode(setupBody.secret, Date.now() + 30_000);
    const stepUp = await app.inject({
      method: "POST",
      url: "/dev/v1/me/two-factor/verify",
      headers: H(user.cookie),
      payload: { token: code1 },
    });
    expect(stepUp.statusCode).toBe(200);
    expect(stepUp.json()).toMatchObject({ ok: true });
    expect(typeof (stepUp.json() as { expiresAt?: unknown }).expiresAt).toBe("string");

    // Recovery code: single-use.
    const recovery = setupBody.recoveryCodes[0] ?? "";
    const use1 = await app.inject({
      method: "POST",
      url: "/dev/v1/me/two-factor/recovery",
      headers: H(user.cookie),
      payload: { code: recovery },
    });
    expect(use1.statusCode).toBe(200);
    const use2 = await app.inject({
      method: "POST",
      url: "/dev/v1/me/two-factor/recovery",
      headers: H(user.cookie),
      payload: { code: recovery },
    });
    expect(use2.statusCode).toBe(400);
    expect(use2.json()).toMatchObject({ code: "invalid_recovery_code" });

    const [afterRow] = await db.select().from(userTotp).where(eq(userTotp.userId, user.id));
    if (!afterRow) throw new Error("user_totp row missing at end");
    expect(afterRow.verifiedAt).not.toBeNull();
    expect(afterRow.recoveryHashes).toHaveLength(9);
  });

  it("domain verify: DNS TXT success marks verified; failure stays pending with a reason; role gate", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const owner = await makeUser("domowner");
    const reader = await makeUser("domreader");

    const created = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      headers: H(owner.cookie),
      payload: { name: `Domain Org ${stamp}`, description: "domain wiring test" },
    });
    expect(created.statusCode).toBe(201);
    const org = created.json() as { id: string; description: string | null };
    expect(org.description).toBe("domain wiring test");
    orgIds.push(org.id);

    await db.insert(organizationMembers).values({
      organizationId: org.id,
      userId: reader.id,
      role: "readonly",
    });

    const row = await addDomain(db, {
      orgId: org.id,
      actorId: owner.id,
      actorEmail: owner.email,
      domain: "wire-verify.example.com",
    });

    // Failure: no TXT, HTTPS unreachable → pending + plain-language reason.
    const failed = await verifyDomain(db, {
      orgId: org.id,
      actorId: owner.id,
      actorEmail: owner.email,
      domain: "wire-verify.example.com",
      deps: {
        resolveTxt: async () => [],
        fetchText: async () => {
          throw new Error("unreachable");
        },
      },
    });
    expect(failed.state).toBe("pending");
    expect(failed.failureReason ?? "").toContain("_agentstore-verify.wire-verify.example.com");

    // Readonly member cannot verify.
    await expect(
      verifyDomain(db, {
        orgId: org.id,
        actorId: reader.id,
        actorEmail: reader.email,
        domain: "wire-verify.example.com",
        deps: { resolveTxt: async () => [`agentstore-verify=${row.verificationToken}`] },
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Success via DNS TXT.
    const ok = await verifyDomain(db, {
      orgId: org.id,
      actorId: owner.id,
      actorEmail: owner.email,
      domain: "wire-verify.example.com",
      deps: {
        resolveTxt: async (_domain, name) => {
          expect(name).toBe("_agentstore-verify.wire-verify.example.com");
          return [`agentstore-verify=${row.verificationToken}`];
        },
        fetchText: async () => {
          throw new Error("should not be called when TXT passes");
        },
      },
    });
    expect(ok.state).toBe("verified");
    expect(ok.row.status).toBe("verified");
    expect(ok.row.verifiedAt).not.toBeNull();
  });

  it("agreements: list shows acceptance state, accept records once (idempotent), readonly cannot accept", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const owner = await makeUser("agowner");
    const reader = await makeUser("agreader");

    const created = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      headers: H(owner.cookie),
      payload: { name: `Agreement Org ${stamp}` },
    });
    expect(created.statusCode).toBe(201);
    const org = created.json() as { id: string };
    orgIds.push(org.id);

    await db.insert(organizationMembers).values({
      organizationId: org.id,
      userId: reader.id,
      role: "readonly",
    });

    const [agreement] = await db
      .insert(agreements)
      .values({
        kind: "publisher_agreement",
        version: `9.9.9-wire-${stamp}`,
        bodyMd: "test body",
        status: "published",
        effectiveAt: new Date(),
      })
      .returning({ id: agreements.id });
    if (!agreement) throw new Error("agreement insert failed");
    agreementIds.push(agreement.id);

    const list1 = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${org.id}/agreements`,
      headers: H(owner.cookie),
    });
    expect(list1.statusCode).toBe(200);
    const items1 = (list1.json() as { items: Array<{ id: string; accepted: boolean }> }).items;
    const mine = items1.find((i) => i.id === agreement.id);
    expect(mine?.accepted).toBe(false);

    const denied = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${org.id}/agreements`,
      headers: H(reader.cookie),
      payload: { agreementId: agreement.id, typedName: "Read Only" },
    });
    expect(denied.statusCode).toBe(403);

    const accept = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${org.id}/agreements`,
      headers: H(owner.cookie),
      payload: { agreementId: agreement.id, typedName: "Asha Owner" },
    });
    expect(accept.statusCode).toBe(201);
    expect(accept.json()).toMatchObject({ kind: "publisher_agreement", alreadyAccepted: false });

    const again = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${org.id}/agreements`,
      headers: H(owner.cookie),
      payload: { agreementId: agreement.id, typedName: "Asha Owner" },
    });
    expect(again.statusCode).toBe(201);
    expect(again.json()).toMatchObject({ alreadyAccepted: true });

    const list2 = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${org.id}/agreements`,
      headers: H(owner.cookie),
    });
    const items2 = (list2.json() as { items: Array<{ id: string; accepted: boolean; acceptedAt: string | null }> }).items;
    const mine2 = items2.find((i) => i.id === agreement.id);
    expect(mine2?.accepted).toBe(true);
    expect(mine2?.acceptedAt).toBeTruthy();

    // Non-member sees nothing (404, no existence leak).
    const outsider = await makeUser("agoutsider");
    const sneak = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${org.id}/agreements`,
      headers: H(outsider.cookie),
    });
    expect(sneak.statusCode).toBe(404);
  });

  it("OIDC DB store (live): JIT user + parent-domain org match + readonly membership + session", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const store = createDbOidcUserStore(url);

    const owner = await makeUser("oidcowner");
    const created = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      headers: H(owner.cookie),
      payload: { name: `SSO Org ${stamp}` },
    });
    expect(created.statusCode).toBe(201);
    const org = created.json() as { id: string };
    orgIds.push(org.id);

    const parentDomain = `sso-${stamp}.example.com`;
    await db.insert(organizationDomains).values({
      organizationId: org.id,
      domain: parentDomain,
      status: "verified",
      verificationToken: "test-token",
      verifiedAt: new Date(),
    });

    // JIT-provisioned user (password hash is an unusable random secret
    // in the real callback path; here a test-only hash suffices).
    const jitEmail = nextEmail("jit");
    const jit = await store.createUser({
      email: jitEmail,
      name: "JIT Person",
      passwordHash: hashPassword("unused-jit-random"),
    });
    userIds.push(jit.id);
    emails.push(jitEmail);

    const found = await store.findUserByEmail(jitEmail);
    expect(found?.id).toBe(jit.id);

    // Parent-domain rule: app.<parent> resolves to the org; unrelated → null.
    const matched = await store.findVerifiedOrgByDomain(`app.${parentDomain}`);
    expect(matched?.id).toBe(org.id);
    expect(await store.findVerifiedOrgByDomain(`other-${stamp}.example.org`)).toBeNull();

    // JIT membership is readonly by construction.
    await store.addMembership(org.id, jit.id, "readonly");
    const memberRows = await db
      .select()
      .from(organizationMembers)
      .where(eq(organizationMembers.userId, jit.id));
    expect(memberRows[0]?.role).toBe("readonly");

    // Session row created; plaintext token resolves by hash.
    const token = await store.createSession(jit.id);
    expect(token.length).toBeGreaterThanOrEqual(32);
    const sessionRows = await db
      .select()
      .from(sessions)
      .where(eq(sessions.tokenHash, hashToken(token)));
    expect(sessionRows[0]?.userId).toBe(jit.id);
  });
});
