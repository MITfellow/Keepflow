import { afterAll, describe, expect, it } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agreementAcceptances,
  auditEvents,
  ledgerEntries,
  organizationDomains,
  organizationInvitations,
  organizationMembers,
  organizations,
  sessions,
  users,
  workspaces,
  workspaceMembers,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";
import { markDomainVerified } from "./service.js";

/**
 * Organization tenancy flows (D1 core) against the real database:
 * create/read/patch, role matrix, cross-org isolation (404),
 * admin-cannot-manage-owner/admin, last-owner guard, invitation
 * lifecycle (hash-only storage, single-use, expiry, revoke, resend),
 * domain rows + internal verification transition, ETag/If-Match,
 * Idempotency-Key replay, cursor pagination, and migration-0017 RLS
 * GUC behavior. Skipped when DATABASE_URL is unset.
 *
 * Most users are inserted directly (DB session rows) so the suite
 * does not trip the platform's per-IP signup rate limit; one real
 * signup exercises the public auth path end to end.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("dev organizations (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  const cookies = new Map<string, string>(); // userId -> cookie

  let ownerId = "";
  let ownerCookie = "";
  let orgA = "";
  let orgASlug = "";
  const T = 60_000;

  function nextEmail(tag: string): string {
    seq += 1;
    return `orgs-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(tag: string): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({ email, name: `Org ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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
    const cookie = `as_session=${token}`;
    cookies.set(user.id, cookie);
    return { id: user.id, email, cookie };
  }

  const H = (cookie: string) => ({ cookie });

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        await db.delete(agreementAcceptances).where(inArray(agreementAcceptances.organizationId, orgIds));
        await db.delete(organizationDomains).where(inArray(organizationDomains.organizationId, orgIds));
        await db.delete(organizationInvitations).where(inArray(organizationInvitations.organizationId, orgIds));
        await db.delete(organizationMembers).where(inArray(organizationMembers.organizationId, orgIds));
        await db.delete(organizations).where(inArray(organizations.id, orgIds));
      }
      if (emails.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.actor, emails));
      }
      if (userIds.length) {
        const owned = await db
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(inArray(workspaces.ownerId, userIds));
        const wsIds = owned.map((w) => w.id);
        if (wsIds.length) {
          await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, wsIds));
          await db.delete(ledgerEntries).where(inArray(ledgerEntries.workspaceId, wsIds));
          await db.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, wsIds));
          await db.delete(workspaces).where(inArray(workspaces.id, wsIds));
        }
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  it("unauthenticated create is 401; real signup user can create an organization", async () => {
    const anon = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: "Nope Org", countryRegion: "US" },
    });
    expect(anon.statusCode).toBe(401);

    const email = nextEmail("owner");
    const signup = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email, password: "correct-horse-battery", name: "Org Owner" },
    });
    expect(signup.statusCode).toBe(201);
    ownerId = (signup.json() as { userId: string }).userId;
    userIds.push(ownerId);
    emails.push(email);
    ownerCookie = String(signup.headers["set-cookie"]).split(";")[0] ?? "";
    cookies.set(ownerId, ownerCookie);

    const res = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: "Matrix Labs", countryRegion: "US" },
      headers: H(ownerCookie),
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as { id: string; slug: string; name: string; country: string; countryRegion: string; status: string; verificationState: string; version: number; yourRole: string };
    orgA = body.id;
    orgASlug = body.slug;
    orgIds.push(orgA);
    expect(body.slug).toBe("matrix-labs");
    expect(body.country).toBe("US");
    expect(body.countryRegion).toBe("US");
    expect(body.status).toBe("active");
    expect(body.verificationState).toBe("unverified");
    expect(body.yourRole).toBe("owner");
    expect(res.headers.etag).toBe(`"${body.version}"`);

    const got = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgA}`, headers: H(ownerCookie) });
    expect(got.statusCode).toBe(200);
    expect((got.json() as { id: string }).id).toBe(orgA);

    const mine = await app.inject({ method: "GET", url: "/dev/v1/organizations", headers: H(ownerCookie) });
    expect(mine.statusCode).toBe(200);
    const items = (mine.json() as { items: Array<{ id: string; yourRole: string }> }).items;
    expect(items.some((i) => i.id === orgA && i.yourRole === "owner")).toBe(true);
  }, T);

  it("slug conflicts, validation problems, ETag/If-Match, and idempotency replay", async () => {
    const dup = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: "Copycat", slug: orgASlug, countryRegion: "US" },
      headers: H(ownerCookie),
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toMatchObject({ status: 409, code: "slug_taken" });

    const bad = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: "Bad Slug Org", slug: "Bad Slug!" },
      headers: H(ownerCookie),
    });
    expect(bad.statusCode).toBe(422);
    const badBody = bad.json() as { title: string; code: string; detail: string; fields?: unknown[] };
    expect(badBody.title).toBeTruthy();
    expect(badBody.code).toBe("validation_failed");
    expect(Array.isArray(badBody.fields)).toBe(true);

    const noName = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: {},
      headers: H(ownerCookie),
    });
    expect(noName.statusCode).toBe(422);

    // ETag / If-Match
    const got = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgA}`, headers: H(ownerCookie) });
    const version = (got.json() as { version: number }).version;
    expect(got.headers.etag).toBe(`"${version}"`);
    const patched = await app.inject({
      method: "PATCH",
      url: `/dev/v1/organizations/${orgA}`,
      payload: { name: "Matrix Labs Prime" },
      headers: { ...H(ownerCookie), "if-match": `"${version}"` },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect((patched.json() as { version: number }).version).toBe(version + 1);

    const stale = await app.inject({
      method: "PATCH",
      url: `/dev/v1/organizations/${orgA}`,
      payload: { name: "Stale Write" },
      headers: { ...H(ownerCookie), "if-match": `"${version}"` },
    });
    expect(stale.statusCode).toBe(412);
    expect(stale.json()).toMatchObject({ code: "precondition_failed" });

    // Idempotency-Key replay (success) and conflict (different body)
    const idemKey = `idem-${stamp}`;
    const idemSlug = `idem-org-${stamp}`;
    const first = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: "Idem Org", slug: idemSlug, countryRegion: "GB" },
      headers: { ...H(ownerCookie), "idempotency-key": idemKey },
    });
    expect(first.statusCode, first.body).toBe(201);
    const idemOrgId = (first.json() as { id: string }).id;
    orgIds.push(idemOrgId);

    const replay = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: "Idem Org", slug: idemSlug, countryRegion: "GB" },
      headers: { ...H(ownerCookie), "idempotency-key": idemKey },
    });
    expect(replay.statusCode).toBe(201);
    expect((replay.json() as { id: string }).id).toBe(idemOrgId);
    expect(replay.headers["idempotency-replayed"]).toBe("true");

    const conflict = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: "Different Org", slug: `other-${stamp}`, countryRegion: "GB" },
      headers: { ...H(ownerCookie), "idempotency-key": idemKey },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ code: "idempotency_conflict" });
  }, T);

  it("cross-org isolation: non-members and other-org members get 404 everywhere", async () => {
    const outsider = await makeUser("outsider");
    const orgBRes = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: "Beta Org", countryRegion: "DE" },
      headers: H(outsider.cookie),
    });
    expect(orgBRes.statusCode, orgBRes.body).toBe(201);
    const orgB = (orgBRes.json() as { id: string }).id;
    orgIds.push(orgB);

    const attempts: Array<{ method: string; url: string; payload?: unknown }> = [
      { method: "GET", url: `/dev/v1/organizations/${orgA}` },
      { method: "PATCH", url: `/dev/v1/organizations/${orgA}`, payload: { name: "Hijacked" } },
      { method: "GET", url: `/dev/v1/organizations/${orgA}/members` },
      { method: "POST", url: `/dev/v1/organizations/${orgA}/members`, payload: { userId: outsider.id, role: "developer" } },
      { method: "GET", url: `/dev/v1/organizations/${orgA}/invitations` },
      { method: "POST", url: `/dev/v1/organizations/${orgA}/invitations`, payload: { email: "x@example.invalid", role: "developer" } },
      { method: "GET", url: `/dev/v1/organizations/${orgA}/domains` },
      { method: "POST", url: `/dev/v1/organizations/${orgA}/domains`, payload: { domain: "evil.example.com" } },
      { method: "GET", url: `/dev/v1/organizations/${orgB}` }, // ownerCookie below uses outsider org as foreign
    ];
    for (const attempt of attempts.slice(0, 8)) {
      const res = await app.inject({
        method: attempt.method as "GET" | "POST" | "PATCH",
        url: attempt.url,
        ...(attempt.payload !== undefined ? { payload: attempt.payload as Record<string, unknown> } : {}),
        headers: H(outsider.cookie),
      });
      expect(res.statusCode, `${attempt.method} ${attempt.url} as outsider`).toBe(404);
      expect(res.json()).toMatchObject({ code: "not_found" });
    }
    // Org A owner is not a member of org B: also 404 (no dual-read fallback).
    const foreign = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgB}`, headers: H(ownerCookie) });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toMatchObject({ code: "not_found" });

    // Malformed id is also a safe 404, never a 500.
    const malformed = await app.inject({ method: "GET", url: "/dev/v1/organizations/not-a-uuid", headers: H(ownerCookie) });
    expect(malformed.statusCode).toBe(404);
  }, T);

  it("role matrix: each of the 7 roles can/cannot each org action", async () => {
    const roles = ["owner", "admin", "developer", "analyst", "support", "billing", "readonly"] as const;
    const actors = new Map<string, { id: string; cookie: string }>();
    actors.set("owner", { id: ownerId, cookie: ownerCookie });
    for (const role of roles) {
      if (role === "owner") continue;
      const u = await makeUser(role);
      const added = await app.inject({
        method: "POST",
        url: `/dev/v1/organizations/${orgA}/members`,
        payload: { userId: u.id, role },
        headers: H(ownerCookie),
      });
      expect(added.statusCode, `owner adds ${role}`).toBe(201);
      actors.set(role, { id: u.id, cookie: u.cookie });
    }

    const isManager = (role: string) => role === "owner" || role === "admin";

    for (const role of roles) {
      const actor = actors.get(role);
      if (!actor) throw new Error(`missing actor ${role}`);
      const tag = `${role}(${stamp})`;

      const got = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgA}`, headers: H(actor.cookie) });
      expect(got.statusCode, `${tag} GET org`).toBe(200);

      const members = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgA}/members`, headers: H(actor.cookie) });
      expect(members.statusCode, `${tag} GET members`).toBe(200);

      const domainsList = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgA}/domains`, headers: H(actor.cookie) });
      expect(domainsList.statusCode, `${tag} GET domains`).toBe(200);

      const patch = await app.inject({
        method: "PATCH",
        url: `/dev/v1/organizations/${orgA}`,
        payload: { name: `Matrix ${role}` },
        headers: H(actor.cookie),
      });
      expect(patch.statusCode, `${tag} PATCH org`).toBe(isManager(role) ? 200 : 403);

      const domain = await app.inject({
        method: "POST",
        url: `/dev/v1/organizations/${orgA}/domains`,
        payload: { domain: `matrix-${role}-${stamp}.example.com` },
        headers: H(actor.cookie),
      });
      expect(domain.statusCode, `${tag} POST domain`).toBe(isManager(role) ? 201 : 403);

      const invite = await app.inject({
        method: "POST",
        url: `/dev/v1/organizations/${orgA}/invitations`,
        payload: { email: nextEmail(`inv-${role}`), role: "developer" },
        headers: H(actor.cookie),
      });
      expect(invite.statusCode, `${tag} POST invitation`).toBe(isManager(role) ? 201 : 403);

      const pending = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgA}/invitations`, headers: H(actor.cookie) });
      expect(pending.statusCode, `${tag} GET invitations`).toBe(isManager(role) ? 200 : 403);

      // Direct member add with a fresh disposable user.
      const disposable = await makeUser(`disp-${role}`);
      const add = await app.inject({
        method: "POST",
        url: `/dev/v1/organizations/${orgA}/members`,
        payload: { userId: disposable.id, role: "developer" },
        headers: H(actor.cookie),
      });
      expect(add.statusCode, `${tag} POST member`).toBe(isManager(role) ? 201 : 403);
      if (isManager(role)) {
        const rm = await app.inject({ method: "DELETE", url: `/dev/v1/organizations/${orgA}/members/${disposable.id}`, headers: H(ownerCookie) });
        expect(rm.statusCode, `${tag} cleanup remove`).toBe(200);
      }

      // Role change on a fresh member pre-added by the owner.
      const target = await makeUser(`tgt-${role}`);
      const preAdd = await app.inject({
        method: "POST",
        url: `/dev/v1/organizations/${orgA}/members`,
        payload: { userId: target.id, role: "developer" },
        headers: H(ownerCookie),
      });
      expect(preAdd.statusCode).toBe(201);
      const change = await app.inject({
        method: "PATCH",
        url: `/dev/v1/organizations/${orgA}/members/${target.id}`,
        payload: { role: "analyst" },
        headers: H(actor.cookie),
      });
      expect(change.statusCode, `${tag} PATCH member role`).toBe(isManager(role) ? 200 : 403);
      const remove = await app.inject({
        method: "DELETE",
        url: `/dev/v1/organizations/${orgA}/members/${target.id}`,
        headers: H(actor.cookie),
      });
      expect(remove.statusCode, `${tag} DELETE member`).toBe(isManager(role) ? 200 : 403);
      if (!isManager(role)) {
        // Still a member (403 removed nothing): owner cleans up.
        const rm = await app.inject({ method: "DELETE", url: `/dev/v1/organizations/${orgA}/members/${target.id}`, headers: H(ownerCookie) });
        expect(rm.statusCode).toBe(200);
      }
    }
  }, T);

  it("admins cannot manage owners/admins or close the organization", async () => {
    // Derive the admin actor from the members list (role === admin).
    const members = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgA}/members?limit=100`, headers: H(ownerCookie) });
    const items = (members.json() as { items: Array<{ userId: string; role: string }> }).items;
    const adminRow = items.find((m) => m.role === "admin");
    if (!adminRow) throw new Error("admin member missing");
    const adminUserId = adminRow.userId;
    const adminCookie2 = cookies.get(adminUserId) ?? "";
    expect(adminCookie2).toBeTruthy();

    const demoteOwner = await app.inject({
      method: "PATCH",
      url: `/dev/v1/organizations/${orgA}/members/${ownerId}`,
      payload: { role: "developer" },
      headers: H(adminCookie2),
    });
    expect(demoteOwner.statusCode, demoteOwner.body).toBe(403);

    const removeOwner = await app.inject({
      method: "DELETE",
      url: `/dev/v1/organizations/${orgA}/members/${ownerId}`,
      headers: H(adminCookie2),
    });
    expect(removeOwner.statusCode).toBe(403);

    const fresh = await makeUser("wouldbeadmin");
    const addAdmin = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/members`,
      payload: { userId: fresh.id, role: "admin" },
      headers: H(adminCookie2),
    });
    expect(addAdmin.statusCode).toBe(403);

    const inviteAdmin = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/invitations`,
      payload: { email: nextEmail("admininv"), role: "admin" },
      headers: H(adminCookie2),
    });
    expect(inviteAdmin.statusCode).toBe(403);

    const close = await app.inject({
      method: "PATCH",
      url: `/dev/v1/organizations/${orgA}`,
      payload: { status: "closed" },
      headers: H(adminCookie2),
    });
    expect(close.statusCode).toBe(403);
  }, T);

  it("last owner cannot be demoted or removed until another owner exists", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: "Gamma Org", slug: `gamma-${stamp}`, countryRegion: "FR" },
      headers: H(ownerCookie),
    });
    expect(res.statusCode, res.body).toBe(201);
    const orgC = (res.json() as { id: string }).id;
    orgIds.push(orgC);

    const demote = await app.inject({
      method: "PATCH",
      url: `/dev/v1/organizations/${orgC}/members/${ownerId}`,
      payload: { role: "admin" },
      headers: H(ownerCookie),
    });
    expect(demote.statusCode).toBe(409);
    expect(demote.json()).toMatchObject({ code: "last_owner" });

    const remove = await app.inject({
      method: "DELETE",
      url: `/dev/v1/organizations/${orgC}/members/${ownerId}`,
      headers: H(ownerCookie),
    });
    expect(remove.statusCode).toBe(409);
    expect(remove.json()).toMatchObject({ code: "last_owner" });

    const second = await makeUser("secondowner");
    const promote = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgC}/members`,
      payload: { userId: second.id, role: "owner" },
      headers: H(ownerCookie),
    });
    expect(promote.statusCode, promote.body).toBe(201);

    const demoteNow = await app.inject({
      method: "PATCH",
      url: `/dev/v1/organizations/${orgC}/members/${ownerId}`,
      payload: { role: "developer" },
      headers: H(ownerCookie),
    });
    expect(demoteNow.statusCode, demoteNow.body).toBe(200);

    // The remaining owner can now remove the founder.
    const removed = await app.inject({
      method: "DELETE",
      url: `/dev/v1/organizations/${orgC}/members/${ownerId}`,
      headers: H(second.cookie),
    });
    expect(removed.statusCode).toBe(200);
  }, T);

  it("invitations: hashed token, single-use accept, resend, revoke, expiry", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    const invitee = await makeUser("invitee");
    const inv = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/invitations`,
      payload: { email: invitee.email, role: "analyst" },
      headers: H(ownerCookie),
    });
    expect(inv.statusCode, inv.body).toBe(201);
    const invBody = inv.json() as { invitationId: string; token: string; emailSent: boolean };
    expect(invBody.token).toBeTruthy();
    expect(invBody.emailSent).toBe(false);

    const rows = await db.select().from(organizationInvitations).where(eq(organizationInvitations.id, invBody.invitationId));
    expect(rows[0]?.tokenHash).toBe(createHash("sha256").update(invBody.token).digest("hex"));
    expect(rows[0]?.tokenHash).not.toBe(invBody.token);

    const pending = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgA}/invitations`, headers: H(ownerCookie) });
    const pendingItems = (pending.json() as { items: Array<{ id: string }> }).items;
    expect(pendingItems.some((i) => i.id === invBody.invitationId)).toBe(true);

    const accepted = await app.inject({
      method: "POST",
      url: "/dev/v1/invitations/accept",
      payload: { token: invBody.token },
      headers: H(invitee.cookie),
    });
    expect(accepted.statusCode, accepted.body).toBe(201);
    expect(accepted.json()).toMatchObject({ organizationId: orgA, role: "analyst", userId: invitee.id });

    const secondAccept = await app.inject({
      method: "POST",
      url: "/dev/v1/invitations/accept",
      payload: { token: invBody.token },
      headers: H(invitee.cookie),
    });
    expect(secondAccept.statusCode).toBe(409);

    // Resend supersedes the previous live invitation for the email.
    const resendEmail = nextEmail("resend");
    const first = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/invitations`,
      payload: { email: resendEmail, role: "developer" },
      headers: H(ownerCookie),
    });
    expect(first.statusCode).toBe(201);
    const token1 = (first.json() as { token: string }).token;
    const second = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/invitations`,
      payload: { email: resendEmail, role: "support" },
      headers: H(ownerCookie),
    });
    expect(second.statusCode).toBe(201);
    const token2 = (second.json() as { token: string }).token;
    expect(token2).not.toBe(token1);

    const stale = await app.inject({
      method: "POST",
      url: "/dev/v1/invitations/accept",
      payload: { token: token1 },
      headers: H(invitee.cookie),
    });
    expect(stale.statusCode).toBe(404);

    const resendUser = await makeUser("resenduser");
    const accepted2 = await app.inject({
      method: "POST",
      url: "/dev/v1/invitations/accept",
      payload: { token: token2 },
      headers: H(resendUser.cookie),
    });
    expect(accepted2.statusCode, accepted2.body).toBe(201);
    expect(accepted2.json()).toMatchObject({ role: "support" });

    // Revoke blocks acceptance.
    const revokeEmail = nextEmail("revoke");
    const inv3 = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/invitations`,
      payload: { email: revokeEmail, role: "readonly" },
      headers: H(ownerCookie),
    });
    expect(inv3.statusCode).toBe(201);
    const inv3Body = inv3.json() as { invitationId: string; token: string };
    const revoked = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/invitations/${inv3Body.invitationId}/revoke`,
      payload: {},
      headers: H(ownerCookie),
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    const revokedAccept = await app.inject({
      method: "POST",
      url: "/dev/v1/invitations/accept",
      payload: { token: inv3Body.token },
      headers: H(invitee.cookie),
    });
    expect(revokedAccept.statusCode).toBe(404);

    // Expired invitations are 422.
    const expEmail = nextEmail("expire");
    const inv4 = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/invitations`,
      payload: { email: expEmail, role: "readonly" },
      headers: H(ownerCookie),
    });
    expect(inv4.statusCode).toBe(201);
    const inv4Body = inv4.json() as { invitationId: string; token: string };
    await db
      .update(organizationInvitations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(organizationInvitations.id, inv4Body.invitationId));
    const expired = await app.inject({
      method: "POST",
      url: "/dev/v1/invitations/accept",
      payload: { token: inv4Body.token },
      headers: H(invitee.cookie),
    });
    expect(expired.statusCode).toBe(422);
    expect(expired.json()).toMatchObject({ code: "invitation_expired" });

    // Unknown token: 404.
    const unknown = await app.inject({
      method: "POST",
      url: "/dev/v1/invitations/accept",
      payload: { token: "deadbeef".repeat(8) },
      headers: H(invitee.cookie),
    });
    expect(unknown.statusCode).toBe(404);
  }, T);

  it("domains: challenge token issued once, internal verified transition, conflicts", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const domain = `verify-${stamp}.example.com`;

    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/domains`,
      payload: { domain },
      headers: H(ownerCookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const createdBody = created.json() as { domain: string; status: string; verificationToken: string };
    expect(createdBody.status).toBe("pending");
    expect(createdBody.verificationToken.length).toBeGreaterThanOrEqual(32);

    // Re-adding a pending domain regenerates the challenge (resend).
    const resent = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/domains`,
      payload: { domain },
      headers: H(ownerCookie),
    });
    expect(resent.statusCode).toBe(201);
    expect((resent.json() as { verificationToken: string }).verificationToken).not.toBe(createdBody.verificationToken);

    // The DNS verification module's internal transition.
    const verified = await markDomainVerified(db, orgA, domain);
    expect(verified.status).toBe("verified");
    expect(verified.verifiedAt).not.toBeNull();

    const listed = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgA}/domains`, headers: H(ownerCookie) });
    expect(listed.statusCode).toBe(200);
    const listedItems = (listed.json() as { items: Array<{ domain: string; status: string; verificationToken?: string }> }).items;
    const row = listedItems.find((i) => i.domain === domain);
    expect(row?.status).toBe("verified");
    expect(row?.verificationToken).toBeUndefined();

    const conflict = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/domains`,
      payload: { domain },
      headers: H(ownerCookie),
    });
    expect(conflict.statusCode).toBe(409);

    const invalid = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/domains`,
      payload: { domain: "https://not-a-domain.example.com/path" },
      headers: H(ownerCookie),
    });
    expect(invalid.statusCode).toBe(422);
  }, T);

  it("members cursor pagination is stable and validates inputs", async () => {
    const page1 = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgA}/members?limit=2`, headers: H(ownerCookie) });
    expect(page1.statusCode).toBe(200);
    const p1 = page1.json() as { items: Array<{ userId: string }>; nextCursor: string | null; hasMore: boolean };
    expect(p1.items).toHaveLength(2);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBeTruthy();

    const page2 = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/members?limit=2&cursor=${encodeURIComponent(p1.nextCursor ?? "")}`,
      headers: H(ownerCookie),
    });
    expect(page2.statusCode).toBe(200);
    const p2 = page2.json() as { items: Array<{ userId: string }> };
    expect(p2.items.length).toBeGreaterThan(0);
    const ids1 = new Set(p1.items.map((i) => i.userId));
    expect(p2.items.every((i) => !ids1.has(i.userId))).toBe(true);

    const badCursor = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgA}/members?cursor=!!!`, headers: H(ownerCookie) });
    expect(badCursor.statusCode).toBe(422);

    const badLimit = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgA}/members?limit=0`, headers: H(ownerCookie) });
    expect(badLimit.statusCode).toBe(422);
  }, T);

  it("RLS (migration 0017): app.org_id / app.workspace_id GUCs filter when set, lax when unset", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    // Two orgs are already populated (orgA + at least one more from cross-org test).
    const allOrgs = await db.select({ id: organizations.id }).from(organizations).where(inArray(organizations.id, orgIds));
    expect(allOrgs.length).toBeGreaterThanOrEqual(2);
    const otherOrg = allOrgs.find((o) => o.id !== orgA)?.id ?? "";

    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.org_id', ${orgA}, true)`);
      const visibleOther = await tx
        .select({ id: organizationMembers.id })
        .from(organizationMembers)
        .where(eq(organizationMembers.organizationId, otherOrg));
      expect(visibleOther).toHaveLength(0);
      const visibleMine = await tx
        .select({ id: organizationMembers.id })
        .from(organizationMembers)
        .where(eq(organizationMembers.organizationId, orgA));
      expect(visibleMine.length).toBeGreaterThan(0);
    });

    // Unset GUC (fresh transaction): lax default — other org rows visible.
    await db.transaction(async (tx) => {
      const visible = await tx
        .select({ id: organizationMembers.id })
        .from(organizationMembers)
        .where(eq(organizationMembers.organizationId, otherOrg));
      expect(visible.length).toBeGreaterThan(0);
    });

    // Workspace side: two workspaces with a ledger row each.
    const [wsA] = await db.insert(workspaces).values({ name: "RLS WS A", ownerId }).returning({ id: workspaces.id });
    const [wsB] = await db.insert(workspaces).values({ name: "RLS WS B", ownerId: otherOrg ? userIds[1] ?? ownerId : ownerId }).returning({ id: workspaces.id });
    if (!wsA || !wsB) throw new Error("workspace inserts failed");
    await db.insert(ledgerEntries).values({ workspaceId: wsA.id, kind: "topup", label: "rls a", amountMinor: 11 });
    await db.insert(ledgerEntries).values({ workspaceId: wsB.id, kind: "topup", label: "rls b", amountMinor: 22 });

    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.workspace_id', ${wsA.id}, true)`);
      const visibleB = await tx.select({ id: ledgerEntries.id }).from(ledgerEntries).where(eq(ledgerEntries.workspaceId, wsB.id));
      expect(visibleB).toHaveLength(0);
      const visibleA = await tx.select({ id: ledgerEntries.id }).from(ledgerEntries).where(eq(ledgerEntries.workspaceId, wsA.id));
      expect(visibleA).toHaveLength(1);
    });
  }, T);
});
