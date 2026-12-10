import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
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
  orgTools,
  outboxEvents,
  publishers,
  runEvents,
  runs,
  sessions,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";

/**
 * Developer Portal Studio flows (D4) against the real database:
 * org tool registration (SSRF-blocked endpoint URLs, duplicate slug
 * 409, soft disable), scope lint (clean draft, high-risk + uncovered
 * permission override, widening vs the stored draft), recorded
 * dry-run playground runs (events + output snapshot + org-scoped
 * list/detail), live-test gates (opt-in → confirmation →
 * published-only), packaging without an envelope, and cross-org
 * 404s. Skipped when DATABASE_URL is unset. Requires migration 0021.
 *
 * Users are inserted directly (DB session rows) so the suite does
 * not trip the platform's per-IP signup rate limit — same pattern as
 * devListings.flow.test.ts; each owner then creates their org
 * through the real /dev/v1 API. The actor's consumer workspace is
 * inserted directly because playground runs execute inside a
 * workspace (no public API creates one here).
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("dev studio (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  const agentSlugs: string[] = [];
  const workspaceIds: string[] = [];

  let userA = { id: "", cookie: "" };
  let userB = { id: "", cookie: "" };
  let orgA = "";
  let orgB = "";
  const T = 60_000;

  const slug = `d4-agent-${stamp}`;
  const version = "0.1.0";
  let hash0 = "";
  let storedManifest: Record<string, unknown> = {};
  let dryRunId = "";

  function nextEmail(tag: string): string {
    seq += 1;
    return `d4-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(tag: string): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({ email, name: `D4 ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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
      payload: { name: `D4 ${tag} Org ${stamp}`, countryRegion: "US" },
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
      .values({ name: `D4 ${tag} Workspace ${stamp}`, ownerId: user.id })
      .returning({ id: workspaces.id });
    if (!ws) throw new Error("workspace insert failed");
    await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: user.id, role: "owner" });
    workspaceIds.push(ws.id);
    return ws.id;
  }

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        const runRows = await db
          .select({ id: runs.id })
          .from(runs)
          .where(inArray(runs.organizationId, orgIds));
        const runIds = runRows.map((r) => r.id);
        if (runIds.length) {
          await db.delete(runEvents).where(inArray(runEvents.runId, runIds));
          await db.delete(runs).where(inArray(runs.id, runIds));
        }
        await db.delete(orgTools).where(inArray(orgTools.organizationId, orgIds));
        await db.delete(outboxEvents).where(inArray(outboxEvents.organizationId, orgIds));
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

  it("registers org tools; SSRF endpoint blocked, duplicate slug 409, soft disable", async () => {
    userA = await makeUser("a");
    userB = await makeUser("b");
    orgA = await makeOrg(userA.cookie, "A");
    orgB = await makeOrg(userB.cookie, "B");
    await makeWorkspace(userA, "A");

    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/tools`,
      payload: { slug: "weather.lookup", name: "Weather lookup", scopes: ["weather.read"], risk: "low" },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const tool = created.json() as { id: string; slug: string; scopes: string[]; risk: string; enabled: boolean };
    expect(tool.slug).toBe("weather.lookup");
    expect(tool.scopes).toEqual(["weather.read"]);
    expect(tool.risk).toBe("low");
    expect(tool.enabled).toBe(true);

    const dup = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/tools`,
      payload: { slug: "weather.lookup", scopes: ["weather.read"] },
      headers: H(userA.cookie),
    });
    expect(dup.statusCode, dup.body).toBe(409);
    expect(dup.json()).toMatchObject({ code: "tool_slug_taken" });

    // IP-literal loopback endpoint: the egress guard blocks it before
    // any DNS (isIP branch in assertPublicHttpsUrl).
    const ssrf = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/tools`,
      payload: { slug: "bad.lookup", scopes: ["bad.read"], endpointUrl: "https://127.0.0.1/x" },
      headers: H(userA.cookie),
    });
    expect(ssrf.statusCode, ssrf.body).toBe(422);
    const ssrfBody = ssrf.json() as { code: string; fields?: Array<{ path: string; issue?: string }> };
    expect(ssrfBody.code).toBe("ssrf_blocked");
    expect(ssrfBody.fields?.some((f) => f.path === "endpointUrl" && f.issue === "ssrf_blocked")).toBe(true);

    const temp = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/tools`,
      payload: { slug: "temp.lookup", scopes: ["temp.read"], risk: "low" },
      headers: H(userA.cookie),
    });
    expect(temp.statusCode, temp.body).toBe(201);
    const tempId = (temp.json() as { id: string }).id;

    const disabled = await app.inject({
      method: "DELETE",
      url: `/dev/v1/organizations/${orgA}/tools/${tempId}`,
      headers: H(userA.cookie),
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    expect(disabled.json()).toMatchObject({ disabled: true });

    const list = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/tools`,
      headers: H(userA.cookie),
    });
    expect(list.statusCode, list.body).toBe(200);
    const items = (list.json() as { items: Array<{ slug: string; enabled: boolean }> }).items;
    expect(items.find((i) => i.slug === "temp.lookup")?.enabled).toBe(false);
    expect(items.find((i) => i.slug === "weather.lookup")?.enabled).toBe(true);
  }, T);

  it("draft with a covered permission lints clean; overrides surface risk + widening", async () => {
    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents`,
      payload: { slug, name: "D4 Studio Agent", tagline: "Studio draft", version },
      headers: H(userA.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const createdBody = created.json() as {
      contentHash: string;
      manifest: Record<string, unknown>;
    };
    hash0 = createdBody.contentHash;
    agentSlugs.push(slug);

    const edited: Record<string, unknown> = {
      ...createdBody.manifest,
      canDo: ["Check the weather for a place and summarize it."],
      toolsUsed: ["weather.lookup"],
      permissions: [
        {
          scope: "weather.read",
          resourcePattern: "weather",
          risk: "low",
          justification: "Reads weather forecasts to answer the task.",
          alwaysRequiresApproval: false,
        },
      ],
    };
    const saved = await app.inject({
      method: "PUT",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/versions/${version}`,
      payload: { manifest: edited, baseContentHash: hash0 },
      headers: H(userA.cookie),
    });
    expect(saved.statusCode, saved.body).toBe(200);
    storedManifest = edited;

    const clean = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/lint`,
      payload: {},
      headers: H(userA.cookie),
    });
    expect(clean.statusCode, clean.body).toBe(200);
    const cleanBody = clean.json() as { findings: Array<{ code: string }>; widening: unknown[] };
    expect(cleanBody.findings.some((f) => f.code === "permission_without_tool")).toBe(false);
    expect(cleanBody.findings.some((f) => f.code === "high_risk_without_approval")).toBe(false);

    const riskyOverride: Record<string, unknown> = {
      ...storedManifest,
      permissions: [
        ...(storedManifest.permissions as unknown[]),
        {
          scope: "mail.send",
          resourcePattern: "inbox",
          risk: "high",
          justification: "Sends mail on behalf of the user.",
          alwaysRequiresApproval: false,
        },
      ],
    };
    const risky = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/lint`,
      payload: { manifest: riskyOverride },
      headers: H(userA.cookie),
    });
    expect(risky.statusCode, risky.body).toBe(200);
    const riskyFindings = (risky.json() as { findings: Array<{ code: string; severity: string; path: string }> }).findings;
    const highRisk = riskyFindings.find((f) => f.code === "high_risk_without_approval");
    expect(highRisk?.severity).toBe("error");
    expect(highRisk?.path).toBe("permissions.1");
    expect(riskyFindings.some((f) => f.code === "permission_without_tool")).toBe(true);

    const widenedOverride: Record<string, unknown> = {
      ...storedManifest,
      autonomyLevel: 5,
      permissions: [
        ...(storedManifest.permissions as unknown[]),
        {
          scope: "files.delete",
          resourcePattern: "drive",
          risk: "medium",
          justification: "Deletes files the user picks.",
          alwaysRequiresApproval: true,
        },
      ],
    };
    const widened = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/lint`,
      payload: { manifest: widenedOverride },
      headers: H(userA.cookie),
    });
    expect(widened.statusCode, widened.body).toBe(200);
    const widenedBody = widened.json() as {
      findings: Array<{ code: string }>;
      widening: Array<{ code: string }>;
    };
    expect(widenedBody.findings.map((f) => f.code)).toContain("permission_added");
    expect(widenedBody.findings.map((f) => f.code)).toContain("autonomy_increased");
    const wideningCodes = widenedBody.widening.map((f) => f.code);
    expect(wideningCodes).toContain("permission_added");
    expect(wideningCodes).toContain("autonomy_increased");
  }, T);

  it("dry-run playground records steps, completes inline, and is org-scoped", async () => {
    const run = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/playground-runs`,
      payload: { task: "Check the weather in Goa this weekend", mode: "dry-run" },
      headers: H(userA.cookie),
    });
    expect(run.statusCode, run.body).toBe(201);
    const runBody = run.json() as {
      runId: string;
      status: string;
      mode: string;
      output: { toolExecuted: boolean; providerKind: string; mode: string };
    };
    expect(runBody.status).toBe("completed");
    expect(runBody.mode).toBe("dry-run");
    expect(runBody.output.toolExecuted).toBe(false);
    expect(runBody.output.providerKind).toBe("playground-recorder");
    dryRunId = runBody.runId;
    expect(dryRunId).toBeTruthy();

    const detail = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/playground-runs/${dryRunId}`,
      headers: H(userA.cookie),
    });
    expect(detail.statusCode, detail.body).toBe(200);
    const detailBody = detail.json() as {
      run: { id: string; status: string; agentSlug: string; source: string };
      events: Array<Record<string, unknown>>;
      snapshot: { toolExecuted: boolean; mode: string; trace: Array<{ kind: string; ref: string }> };
    };
    expect(detailBody.run.id).toBe(dryRunId);
    expect(detailBody.run.status).toBe("completed");
    expect(detailBody.run.agentSlug).toBe(slug);
    expect(detailBody.run.source).toBe("developer_test");
    expect(detailBody.snapshot.toolExecuted).toBe(false);
    expect(detailBody.snapshot.mode).toBe("dry-run");
    expect(detailBody.snapshot.trace).toContainEqual({ kind: "tool", ref: "weather.lookup" });
    expect(
      detailBody.events.some(
        (e) => e["type"] === "step.completed" && e["recorded"] === true && String(e["stepId"]).includes("weather"),
      ),
    ).toBe(true);
    expect(detailBody.events.some((e) => e["type"] === "step.started" && e["stepId"] === "plan")).toBe(true);

    const list = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/playground-runs`,
      headers: H(userA.cookie),
    });
    expect(list.statusCode, list.body).toBe(200);
    const items = (list.json() as { items: Array<{ id: string; mode: string; agentSlug: string }> }).items;
    const mine = items.find((i) => i.id === dryRunId);
    expect(mine?.mode).toBe("dry-run");
    expect(mine?.agentSlug).toBe(slug);

    // The stored run really is tagged developer_test in the org.
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const rows = await db.select().from(runs).where(eq(runs.id, dryRunId));
    expect(rows[0]?.source).toBe("developer_test");
    expect(rows[0]?.organizationId).toBe(orgA);
  }, T);

  it("live-test gates fire in order: opt-in, confirmation, published-only", async () => {
    const noOptIn = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/playground-runs`,
      payload: { task: "Live weather check", mode: "live-test", confirmLiveTest: true },
      headers: H(userA.cookie),
    });
    expect(noOptIn.statusCode, noOptIn.body).toBe(403);
    expect(noOptIn.json()).toMatchObject({ code: "live_test_not_enabled" });

    const optIn = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/live-test-opt-in`,
      payload: { enabled: true },
      headers: H(userA.cookie),
    });
    expect(optIn.statusCode, optIn.body).toBe(200);
    expect(optIn.json()).toMatchObject({ enabled: true });

    const noConfirm = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/playground-runs`,
      payload: { task: "Live weather check", mode: "live-test" },
      headers: H(userA.cookie),
    });
    expect(noConfirm.statusCode, noConfirm.body).toBe(422);
    expect(noConfirm.json()).toMatchObject({ code: "confirmation_required" });

    const draftOnly = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/playground-runs`,
      payload: { task: "Live weather check", mode: "live-test", confirmLiveTest: true },
      headers: H(userA.cookie),
    });
    expect(draftOnly.statusCode, draftOnly.body).toBe(422);
    expect(draftOnly.json()).toMatchObject({ code: "not_published" });
  }, T);

  it("package without envelope returns instructions; cross-org access is 404", async () => {
    const packaged = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/package`,
      payload: {},
      headers: H(userA.cookie),
    });
    expect(packaged.statusCode, packaged.body).toBe(200);
    const packagedBody = packaged.json() as {
      packaged: boolean;
      submitted: boolean;
      manifest: { slug: string };
      contentHash: string;
      instructions: string;
    };
    expect(packagedBody.packaged).toBe(true);
    expect(packagedBody.submitted).toBe(false);
    expect(packagedBody.manifest.slug).toBe(slug);
    expect(packagedBody.contentHash).toBeTruthy();
    expect(packagedBody.instructions).toContain("POST /releases");

    const foreignLint = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/lint`,
      payload: {},
      headers: H(userB.cookie),
    });
    expect(foreignLint.statusCode, foreignLint.body).toBe(404);
    expect(foreignLint.json()).toMatchObject({ code: "not_found" });

    const foreignRun = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/playground-runs/${dryRunId}`,
      headers: H(userB.cookie),
    });
    expect(foreignRun.statusCode, foreignRun.body).toBe(404);
    expect(foreignRun.json()).toMatchObject({ code: "not_found" });
    void orgB;
  }, T);
});
