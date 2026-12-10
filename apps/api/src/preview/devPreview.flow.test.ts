import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agreementAcceptances,
  agents,
  agentVersions,
  auditEvents,
  grants,
  installations,
  organizationDomains,
  organizationInvitations,
  organizationMembers,
  organizations,
  publishers,
  runEvents,
  runs,
  sessions,
  users,
  waitlist,
  workspaceMembers,
  workspaces,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";
import { getAgentDetail, importPackage, transitionVersion } from "../catalog/service.js";
import { draftManifestTemplate } from "../catalog/devListings.js";
import { computeRunStats } from "../evals/service.js";
import { editorialPicks, previewChannels, previewInvites } from "./service.js";

/**
 * Developer Portal preview channels + editorial flows (D12)
 * against the real database: channel create (write role, cross-org
 * 404), invite mint (token shown once, hash never listed),
 * redemption installing the pinned version, replay/expired-token
 * 404s, dry-run preview runs tagged source="preview" and excluded
 * from computeRunStats, own-runs listing, and editorial picks
 * (non-admin 403, admin set, service-level detail surfacing —
 * the HTTP detail response strips `editorial` today because
 * AgentDetailSchema has no such field; asserted as-is below).
 * Skipped when DATABASE_URL is unset. Requires migration 0030.
 *
 * Parallel-safety: routes are registered on the buildApp instance
 * here (no index.ts edit in this slice):
 *   const app = buildApp(...); registerDevPreviewRoutes(app, { databaseUrl: url });
 * Users are inserted directly (DB session rows) so the suite does
 * not trip the per-IP signup rate limit — same pattern as
 * devStudio.flow.test.ts; each owner then creates their org
 * through the real /dev/v1 API. The invited user's consumer
 * workspace is inserted directly (preview installs execute inside
 * a workspace).
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("dev preview + editorial (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  // Routes registered centrally in index.ts (coordinator wiring).

  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  const agentSlugs: string[] = [];
  const workspaceIds: string[] = [];

  let userA = { id: "", cookie: "" };
  let userB = { id: "", cookie: "" };
  let userC = { id: "", email: "", cookie: "" };
  let adminUser = { id: "", cookie: "" };
  let orgA = "";
  let orgB = "";
  let workspaceC = "";
  const T = 60_000;

  const slug = `d12-agent-${stamp}`;
  const publisherSlug = `d12-pub-${stamp}`;
  const version = "0.1.0";
  let agentId = "";
  let channelId = "";
  let inviteToken = "";
  let previewRunId = "";

  function nextEmail(tag: string): string {
    seq += 1;
    return `d12-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(
    tag: string,
    opts: { admin?: boolean } = {},
  ): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({
        email,
        name: `D12 ${tag} ${seq}`,
        passwordHash: hashPassword("correct-horse-battery"),
        ...(opts.admin ? { role: "admin" as const } : {}),
      })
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
      payload: { name: `D12 ${tag} Org ${stamp}`, countryRegion: "US" },
      headers: H(cookie),
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = (res.json() as { id: string }).id;
    orgIds.push(id);
    return id;
  }

  async function makeWorkspace(user: { id: string }, tag: string): Promise<string> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [ws] = await db
      .insert(workspaces)
      .values({ name: `D12 ${tag} Workspace ${stamp}`, ownerId: user.id })
      .returning({ id: workspaces.id });
    if (!ws) throw new Error("workspace insert failed");
    await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: user.id, role: "owner" });
    workspaceIds.push(ws.id);
    return ws.id;
  }

  const channelsUrl = (org: string) => `/dev/v1/organizations/${org}/preview-channels`;

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (agentSlugs.length) {
        const rows = await db.select({ id: agents.id }).from(agents).where(inArray(agents.slug, agentSlugs));
        const agentIds = rows.map((r) => r.id);
        if (agentIds.length) {
          await db.delete(editorialPicks).where(inArray(editorialPicks.agentId, agentIds));
        }
      }
      if (workspaceIds.length) {
        const runRows = await db.select({ id: runs.id }).from(runs).where(inArray(runs.workspaceId, workspaceIds));
        const runIds = runRows.map((r) => r.id);
        if (runIds.length) {
          await db.delete(runEvents).where(inArray(runEvents.runId, runIds));
          await db.delete(runs).where(inArray(runs.id, runIds));
        }
        await db.delete(grants).where(inArray(grants.workspaceId, workspaceIds));
        await db.delete(installations).where(inArray(installations.workspaceId, workspaceIds));
      }
      if (orgIds.length) {
        const runRows = await db.select({ id: runs.id }).from(runs).where(inArray(runs.organizationId, orgIds));
        const runIds = runRows.map((r) => r.id);
        if (runIds.length) {
          await db.delete(runEvents).where(inArray(runEvents.runId, runIds));
          await db.delete(runs).where(inArray(runs.id, runIds));
        }
        const channelRows = await db
          .select({ id: previewChannels.id })
          .from(previewChannels)
          .where(inArray(previewChannels.organizationId, orgIds));
        const channelIds = channelRows.map((r) => r.id);
        if (channelIds.length) {
          await db.delete(previewInvites).where(inArray(previewInvites.channelId, channelIds));
          await db.delete(previewChannels).where(inArray(previewChannels.id, channelIds));
        }
      }
      if (agentSlugs.length) {
        await db.delete(waitlist).where(inArray(waitlist.agentSlug, agentSlugs));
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
      await db.delete(publishers).where(eq(publishers.slug, publisherSlug));
      const actors = [...emails, ...userIds, "d12-test"];
      if (actors.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.actor, actors));
      }
      if (userIds.length) {
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.userId, userIds));
      }
      if (workspaceIds.length) {
        await db.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
      }
      if (userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  it("setup: orgs, invited workspace, admin user, imported+published agent linked to orgA", async () => {
    userA = await makeUser("a");
    userB = await makeUser("b");
    userC = await makeUser("c");
    adminUser = await makeUser("admin", { admin: true });
    orgA = await makeOrg(userA.cookie, "A");
    orgB = await makeOrg(userB.cookie, "B");
    workspaceC = await makeWorkspace(userC, "C");

    const db = getDb(url);
    if (!db) throw new Error("db missing");

    const template = draftManifestTemplate({
      slug,
      name: "D12 Preview Agent",
      tagline: "Preview channel test agent",
      version,
      publisher: {
        id: "00000000-0000-4000-8000-000000000000",
        slug: publisherSlug,
        name: "D12 Publisher",
        verified: false,
      },
    });
    template.canDo = ["Summarize the day from a calendar read."];
    template.permissions = [
      {
        scope: "calendar.read",
        resourcePattern: "primary calendar",
        risk: "low",
        justification: "Reads the calendar to summarize the day.",
        alwaysRequiresApproval: false,
      },
    ];

    const imported = await importPackage(db, template, { actor: "d12-test" });
    expect(imported.status).toBe("imported");
    expect(imported.state).toBe("submitted");
    agentSlugs.push(slug);

    // The org owns the agent once its publisher carries the org.
    await db
      .update(publishers)
      .set({ organizationId: orgA })
      .where(eq(publishers.slug, publisherSlug));

    const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, slug));
    agentId = agentRows[0]?.id ?? "";
    expect(agentId).toBeTruthy();

    await transitionVersion(db, slug, version, "published", "d12-test");
    const versionRows = await db
      .select({ state: agentVersions.state })
      .from(agentVersions)
      .where(and(eq(agentVersions.agentId, agentId), eq(agentVersions.version, version)));
    expect(versionRows[0]?.state).toBe("published");
  }, T);

  it("channel create is write-role/org-scoped; invite token shown once, never listed", async () => {
    const unauthenticated = await app.inject({
      method: "POST",
      url: channelsUrl(orgA),
      payload: { agentSlug: slug, version },
    });
    expect(unauthenticated.statusCode).toBe(401);

    const created = await app.inject({
      method: "POST",
      url: channelsUrl(orgA),
      payload: { agentSlug: slug, version, name: "Beta testers" },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const channel = created.json() as { id: string; status: string; version: string; agentSlug: string };
    channelId = channel.id;
    expect(channel.status).toBe("open");
    expect(channel.version).toBe(version);
    expect(channel.agentSlug).toBe(slug);

    // Cross-org: userB is not a member of orgA (and orgB does not own the agent).
    const crossOrg = await app.inject({
      method: "POST",
      url: channelsUrl(orgA),
      payload: { agentSlug: slug, version },
      headers: H(userB.cookie),
    });
    expect(crossOrg.statusCode, crossOrg.body).toBe(404);

    const wrongOrg = await app.inject({
      method: "POST",
      url: channelsUrl(orgB),
      payload: { agentSlug: slug, version },
      headers: H(userB.cookie),
    });
    expect(wrongOrg.statusCode, wrongOrg.body).toBe(404);

    const list = await app.inject({ method: "GET", url: channelsUrl(orgA), headers: H(userA.cookie) });
    expect(list.statusCode, list.body).toBe(200);
    const items = (list.json() as { items: Array<{ id: string }> }).items;
    expect(items.some((i) => i.id === channelId)).toBe(true);

    const minted = await app.inject({
      method: "POST",
      url: `${channelsUrl(orgA)}/${channelId}/invites`,
      payload: { email: userC.email, ttlDays: 14 },
      headers: H(userA.cookie),
    });
    expect(minted.statusCode, minted.body).toBe(201);
    const mintedBody = minted.json() as { invite: Record<string, unknown>; token: string };
    inviteToken = mintedBody.token;
    expect(inviteToken.length).toBeGreaterThanOrEqual(40);
    expect(Object.keys(mintedBody.invite)).not.toContain("tokenHash");

    const invites = await app.inject({
      method: "GET",
      url: `${channelsUrl(orgA)}/${channelId}/invites`,
      headers: H(userA.cookie),
    });
    expect(invites.statusCode, invites.body).toBe(200);
    const inviteItems = (invites.json() as { items: Array<Record<string, unknown>> }).items;
    const mine = inviteItems.find((i) => i["id"] === mintedBody.invite["id"]);
    expect(mine?.["email"]).toBe(userC.email);
    expect(Object.keys(mine ?? {})).not.toContain("tokenHash");
    expect(Object.keys(mine ?? {})).not.toContain("token");

    // Minting also joined the agent waitlist via joinWaitlist.
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const wl = await db
      .select({ id: waitlist.id })
      .from(waitlist)
      .where(and(eq(waitlist.agentSlug, slug), eq(waitlist.email, userC.email)));
    expect(wl.length).toBe(1);
  }, T);

  it("redeem installs the pinned version once; replay and expired invites are generic 404", async () => {
    const redeemed = await app.inject({
      method: "POST",
      url: `/v1/preview/${inviteToken}/redeem`,
      payload: {},
      headers: H(userC.cookie),
    });
    expect(redeemed.statusCode, redeemed.body).toBe(201);
    const body = redeemed.json() as { installationId: string; slug: string; version: string };
    expect(body.slug).toBe(slug);
    expect(body.version).toBe(version);
    expect(body.installationId).toBeTruthy();

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const instRows = await db.select().from(installations).where(eq(installations.id, body.installationId));
    expect(instRows[0]?.workspaceId).toBe(workspaceC);
    expect(instRows[0]?.agentId).toBe(agentId);
    const pinned = instRows[0]?.versionId
      ? await db
          .select({ version: agentVersions.version })
          .from(agentVersions)
          .where(eq(agentVersions.id, instRows[0].versionId))
      : [];
    expect(pinned[0]?.version).toBe(version);

    const invites = await db.select().from(previewInvites).where(eq(previewInvites.channelId, channelId));
    expect(invites[0]?.redeemedBy).toBe(userC.id);
    expect(invites[0]?.redeemedAt).not.toBeNull();

    // Replay: same user and a different user both get the generic 404.
    const replay = await app.inject({
      method: "POST",
      url: `/v1/preview/${inviteToken}/redeem`,
      payload: {},
      headers: H(userC.cookie),
    });
    expect(replay.statusCode, replay.body).toBe(404);
    expect(replay.json()).toMatchObject({ code: "invite_invalid" });

    const replayOther = await app.inject({
      method: "POST",
      url: `/v1/preview/${inviteToken}/redeem`,
      payload: {},
      headers: H(userA.cookie),
    });
    expect(replayOther.statusCode, replayOther.body).toBe(404);
    expect(replayOther.json()).toMatchObject({ code: "invite_invalid" });

    // Expired invite: mint, then force expires_at into the past.
    const minted2 = await app.inject({
      method: "POST",
      url: `${channelsUrl(orgA)}/${channelId}/invites`,
      payload: { email: userC.email },
      headers: H(userA.cookie),
    });
    expect(minted2.statusCode, minted2.body).toBe(201);
    const invite2 = minted2.json() as { invite: { id: string }; token: string };
    await db
      .update(previewInvites)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(previewInvites.id, invite2.invite.id));

    const expired = await app.inject({
      method: "POST",
      url: `/v1/preview/${invite2.token}/redeem`,
      payload: {},
      headers: H(userC.cookie),
    });
    expect(expired.statusCode, expired.body).toBe(404);
    expect(expired.json()).toMatchObject({ code: "invite_invalid" });

    const unknown = await app.inject({
      method: "POST",
      url: `/v1/preview/${"x".repeat(43)}/redeem`,
      payload: {},
      headers: H(userC.cookie),
    });
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(unknown.json()).toMatchObject({ code: "invite_invalid" });
  }, T);

  it("preview run records source=preview, is excluded from public run stats, and lists as own", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const before = await computeRunStats(db, slug);

    const run = await app.inject({
      method: "POST",
      url: "/v1/preview/runs",
      payload: { slug, task: "Summarize my day from the preview calendar" },
      headers: H(userC.cookie),
    });
    expect(run.statusCode, run.body).toBe(201);
    const runBody = run.json() as {
      runId: string;
      status: string;
      source: string;
      version: string;
      output: { toolExecuted: boolean; providerKind: string };
    };
    previewRunId = runBody.runId;
    expect(previewRunId).toBeTruthy();
    expect(runBody.status).toBe("completed");
    expect(runBody.source).toBe("preview");
    expect(runBody.version).toBe(version);
    expect(runBody.output.toolExecuted).toBe(false);
    expect(runBody.output.providerKind).toBe("preview-recorder");

    const rows = await db.select().from(runs).where(eq(runs.id, previewRunId));
    expect(rows[0]?.source).toBe("preview");
    expect(rows[0]?.organizationId).toBe(orgA);
    expect((rows[0]?.input as { preview?: boolean })?.preview).toBe(true);

    const after = await computeRunStats(db, slug);
    expect(after.total).toBe(before.total);

    const mine = await app.inject({
      method: "GET",
      url: "/v1/preview/runs",
      headers: H(userC.cookie),
    });
    expect(mine.statusCode, mine.body).toBe(200);
    const items = (mine.json() as { items: Array<{ id: string; source: string }> }).items;
    expect(items.some((i) => i.id === previewRunId && i.source === "preview")).toBe(true);

    // A user with no redeemed invite cannot run or see preview runs.
    const denied = await app.inject({
      method: "POST",
      url: "/v1/preview/runs",
      payload: { slug, task: "Not invited" },
      headers: H(userA.cookie),
    });
    expect(denied.statusCode, denied.body).toBe(404);
  }, T);

  it("editorial: non-admin 403, admin sets pick, service detail carries it (HTTP strips it today)", async () => {
    const denied = await app.inject({
      method: "POST",
      url: "/dev/v1/admin/editorial-picks",
      payload: { agentSlug: slug, placement: "featured", label: "Editorial pick" },
      headers: H(userA.cookie),
    });
    expect(denied.statusCode, denied.body).toBe(403);
    expect(denied.json()).toMatchObject({ code: "forbidden" });

    const set = await app.inject({
      method: "POST",
      url: "/dev/v1/admin/editorial-picks",
      payload: { agentSlug: slug, placement: "featured", label: "Editorial pick", notes: "D12 test pick" },
      headers: H(adminUser.cookie),
    });
    expect(set.statusCode, set.body).toBe(201);
    const setBody = set.json() as { placement: string; label: string; agentId: string };
    expect(setBody.placement).toBe("featured");
    expect(setBody.label).toBe("Editorial pick");
    expect(setBody.agentId).toBe(agentId);

    // Upsert: setting again updates the single pick row in place.
    const reset = await app.inject({
      method: "POST",
      url: "/dev/v1/admin/editorial-picks",
      payload: { agentSlug: slug, placement: "featured", label: "Editorial pick updated" },
      headers: H(adminUser.cookie),
    });
    expect(reset.statusCode, reset.body).toBe(201);
    expect(reset.json()).toMatchObject({ label: "Editorial pick updated" });

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const pickRows = await db.select().from(editorialPicks).where(eq(editorialPicks.agentId, agentId));
    expect(pickRows).toHaveLength(1);

    const detail = await getAgentDetail(db, slug);
    const withEditorial = detail as unknown as {
      editorial?: { placement: string; label: string };
    } | null;
    expect(withEditorial?.editorial).toEqual({ placement: "featured", label: "Editorial pick updated" });

    // Contracts now declare optional `editorial` (coordinator follow-up
    // landed with D12 integration), so the HTTP body carries it too.
    const http = await app.inject({ method: "GET", url: `/v1/agents/${slug}` });
    expect(http.statusCode, http.body).toBe(200);
    expect((http.json() as { editorial?: unknown }).editorial).toEqual({
      placement: "featured",
      label: "Editorial pick updated",
    });

    const cleared = await app.inject({
      method: "DELETE",
      url: `/dev/v1/admin/editorial-picks/${slug}`,
      headers: H(adminUser.cookie),
    });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json()).toMatchObject({ cleared: true });

    const after = await getAgentDetail(db, slug);
    expect((after as unknown as { editorial?: unknown } | null)?.editorial).toBeUndefined();
  }, T);

  it("submitted-only version: preview install pins it without publishing; runs stay preview-sourced", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const userD = await makeUser("d");
    const workspaceD = await makeWorkspace(userD, "D");

    const slug2 = `${slug}-v2`;
    const publisherSlug2 = `d12-pub2-${stamp}`;
    const template2 = draftManifestTemplate({
      slug: slug2,
      name: "D12 Submitted Agent",
      tagline: "Submitted-only preview agent",
      version: "0.1.0",
      publisher: {
        id: "00000000-0000-4000-8000-000000000000",
        slug: publisherSlug2,
        name: "D12 Publisher Two",
        verified: false,
      },
    });
    template2.permissions = [
      {
        scope: "calendar.read",
        resourcePattern: "primary calendar",
        risk: "low",
        justification: "Reads the calendar for the submitted preview.",
        alwaysRequiresApproval: false,
      },
    ];
    const imported2 = await importPackage(db, template2, { actor: "d12-test" });
    expect(imported2.status).toBe("imported");
    expect(imported2.state).toBe("submitted");
    agentSlugs.push(slug2);
    await db
      .update(publishers)
      .set({ organizationId: orgA })
      .where(eq(publishers.slug, publisherSlug2));

    const channel2Res = await app.inject({
      method: "POST",
      url: channelsUrl(orgA),
      payload: { agentSlug: slug2, version: "0.1.0" },
      headers: H(userA.cookie),
    });
    expect(channel2Res.statusCode, channel2Res.body).toBe(201);
    const channel2 = channel2Res.json() as { id: string };

    const minted = await app.inject({
      method: "POST",
      url: `${channelsUrl(orgA)}/${channel2.id}/invites`,
      payload: { email: userD.email },
      headers: H(userA.cookie),
    });
    expect(minted.statusCode, minted.body).toBe(201);
    const token2 = (minted.json() as { token: string }).token;

    const redeemed = await app.inject({
      method: "POST",
      url: `/v1/preview/${token2}/redeem`,
      payload: {},
      headers: H(userD.cookie),
    });
    expect(redeemed.statusCode, redeemed.body).toBe(201);
    const body2 = redeemed.json() as { installationId: string; slug: string; version: string };
    expect(body2.slug).toBe(slug2);
    expect(body2.version).toBe("0.1.0");

    const instRows = await db.select().from(installations).where(eq(installations.id, body2.installationId));
    expect(instRows[0]?.workspaceId).toBe(workspaceD);
    const pinnedRows = instRows[0]?.versionId
      ? await db.select().from(agentVersions).where(eq(agentVersions.id, instRows[0].versionId))
      : [];
    expect(pinnedRows[0]?.version).toBe("0.1.0");
    expect(pinnedRows[0]?.state).toBe("submitted");

    const run = await app.inject({
      method: "POST",
      url: "/v1/preview/runs",
      payload: { slug: slug2, task: "Preview the submitted build" },
      headers: H(userD.cookie),
    });
    expect(run.statusCode, run.body).toBe(201);
    expect(run.json()).toMatchObject({ source: "preview", status: "completed" });

    const stats = await computeRunStats(db, slug2);
    expect(stats.total).toBe(0);
  }, T);
});
