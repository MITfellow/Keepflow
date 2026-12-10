import { afterAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { strToU8, zipSync } from "fflate";
import { eq, inArray, or } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agentFiles,
  agents,
  agentVersions,
  agreementAcceptances,
  auditEvents,
  evalResults,
  evalRuns,
  evalSuites,
  listingPreviewTokens,
  organizationDomains,
  organizationInvitations,
  organizationMembers,
  organizations,
  orgSigningKeys,
  outboxEvents,
  publishers,
  runEvents,
  runs,
  sessions,
  uploadSessions,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";
import { AGENT_SEEDS, buildManifest } from "../db/seed.js";
import { importPackage, transitionVersion } from "./service.js";
import { submitRelease } from "./releases.js";
import {
  UPLOAD_DIR,
  createUploadSession,
  deleteUploadFiles,
  putPart,
  sweepExpiredUploads,
} from "./uploads.js";
import { generateSigningKeyPair, signManifest } from "./signing.js";

/**
 * Security-fix flows (independent review H-1..H-5) against the real
 * database: upload part/cumulative guards + expired-session sweeper,
 * archive rebinding on resubmit (stale files deleted) with manifest
 * trust normalization, platform eval-slug reservation, recorder eval
 * results never surfacing as storefront scores, consumer run lists
 * excluding developer_test runs, and the platform daily spend cap
 * gating live-tests. Skipped when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const IMPORT_ACTOR = `sec-test-cli-${Date.now()}`;
const MiB = 1024 * 1024;

describeDb("security fixes (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  const agentSlugs: string[] = [];
  const workspaceIds: string[] = [];
  const uploadIds: string[] = [];

  let userA = { id: "", cookie: "" };
  let orgA = "";
  let workspaceId = "";
  const T = 60_000;

  const publishedSlug = `sec-pub-agent-${stamp}`;
  const publishedVersion = "1.0.0";
  const publisherSlug = `sec-pub-${stamp}`;
  const recSlug = `sec-rec-agent-${stamp}`;
  const zipSlug = `sec-zip-agent-${stamp}`;
  const recorderSuiteSlug = `sec-rec-${stamp}`;
  const keyPair = generateSigningKeyPair();
  let keyId = "";

  function nextEmail(tag: string): string {
    seq += 1;
    return `sec-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(tag: string): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({ email, name: `SEC ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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
      payload: { name: `SEC ${tag} Org ${stamp}`, countryRegion: "US" },
      headers: H(cookie),
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = (res.json() as { id: string }).id;
    orgIds.push(id);
    return id;
  }

  async function makeWorkspace(user: { id: string }): Promise<string> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [ws] = await db
      .insert(workspaces)
      .values({ name: `SEC Workspace ${stamp}`, ownerId: user.id })
      .returning({ id: workspaces.id });
    if (!ws) throw new Error("workspace insert failed");
    await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: user.id, role: "owner" });
    workspaceIds.push(ws.id);
    return ws.id;
  }

  function publishedManifest() {
    const seed = AGENT_SEEDS[0];
    if (!seed) throw new Error("seed missing");
    const m = buildManifest(seed, "publisher-uuid-1", {
      slug: publisherSlug,
      name: "SEC Test Publisher",
      verified: false,
      bio: "",
    });
    m.slug = publishedSlug;
    m.id = publishedSlug;
    m.avatarSeed = publishedSlug;
    m.version = publishedVersion;
    m.versions = [
      { version: publishedVersion, publishedAt: "2026-01-01T00:00:00.000Z", changelog: "Initial published version.", current: true },
    ];
    m.evalSuites = m.evalSuites.map((s) => ({ ...s, version: publishedVersion }));
    return m;
  }

  async function agentIdFor(slug: string): Promise<string> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const rows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, slug));
    if (!rows[0]) throw new Error(`agent ${slug} missing`);
    return rows[0].id;
  }

  afterAll(async () => {
    for (const id of uploadIds) {
      await deleteUploadFiles(id).catch(() => undefined);
    }
    const db = getDb(url);
    if (db) {
      const agentRows = agentSlugs.length
        ? await db.select({ id: agents.id }).from(agents).where(inArray(agents.slug, agentSlugs))
        : [];
      const agentIds = agentRows.map((r) => r.id);
      if (agentIds.length) {
        await db.delete(evalResults).where(inArray(evalResults.agentId, agentIds));
        await db.delete(evalRuns).where(inArray(evalRuns.agentId, agentIds));
        const versionRows = await db
          .select({ id: agentVersions.id })
          .from(agentVersions)
          .where(inArray(agentVersions.agentId, agentIds));
        const versionIds = versionRows.map((r) => r.id);
        if (versionIds.length) {
          await db.delete(agentFiles).where(inArray(agentFiles.agentVersionId, versionIds));
        }
      }
      if (orgIds.length) {
        await db.delete(outboxEvents).where(inArray(outboxEvents.organizationId, orgIds));
        await db.delete(uploadSessions).where(inArray(uploadSessions.organizationId, orgIds));
        await db.delete(orgSigningKeys).where(inArray(orgSigningKeys.organizationId, orgIds));
        await db.delete(evalRuns).where(inArray(evalRuns.organizationId, orgIds));
        await db.delete(evalSuites).where(inArray(evalSuites.organizationId, orgIds));
      }
      const runClauses = [];
      if (orgIds.length) runClauses.push(inArray(runs.organizationId, orgIds));
      if (workspaceIds.length) runClauses.push(inArray(runs.workspaceId, workspaceIds));
      if (runClauses.length) {
        const runRows = await db.select({ id: runs.id }).from(runs).where(or(...runClauses));
        const runIds = runRows.map((r) => r.id);
        if (runIds.length) {
          await db.delete(runEvents).where(inArray(runEvents.runId, runIds));
          await db.delete(runs).where(inArray(runs.id, runIds));
        }
      }
      if (agentIds.length) {
        await db.delete(listingPreviewTokens).where(inArray(listingPreviewTokens.agentId, agentIds));
        await db.delete(agentVersions).where(inArray(agentVersions.agentId, agentIds));
        await db.delete(agents).where(inArray(agents.id, agentIds));
      }
      if (orgIds.length) {
        await db.delete(publishers).where(inArray(publishers.organizationId, orgIds));
        await db.delete(agreementAcceptances).where(inArray(agreementAcceptances.organizationId, orgIds));
        await db.delete(organizationDomains).where(inArray(organizationDomains.organizationId, orgIds));
        await db.delete(organizationInvitations).where(inArray(organizationInvitations.organizationId, orgIds));
        await db.delete(organizationMembers).where(inArray(organizationMembers.organizationId, orgIds));
        await db.delete(organizations).where(inArray(organizations.id, orgIds));
      }
      const actors = [...emails, ...userIds, IMPORT_ACTOR];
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

  it("setup: user, org, workspace, signing key, published agent, two drafts, live-test opt-in", async () => {
    userA = await makeUser("a");
    orgA = await makeOrg(userA.cookie, "A");
    workspaceId = await makeWorkspace(userA);

    const keyRes = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/signing-keys`,
      payload: { label: "SEC test key", publicKeyPem: keyPair.publicKeyPem },
      headers: H(userA.cookie),
    });
    expect(keyRes.statusCode, keyRes.body).toBe(201);
    keyId = (keyRes.json() as { keyId: string }).keyId;
    expect(keyId).toBeTruthy();

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const imported = await importPackage(db, publishedManifest(), { actor: IMPORT_ACTOR });
    expect(imported.status).toBe("imported");
    agentSlugs.push(publishedSlug);
    await db.update(publishers).set({ organizationId: orgA }).where(eq(publishers.slug, publisherSlug));
    const published = await transitionVersion(db, publishedSlug, publishedVersion, "published", IMPORT_ACTOR);
    expect(published.state).toBe("published");

    for (const [slug, name] of [
      [recSlug, "SEC Recorder Agent"],
      [zipSlug, "SEC Zip Agent"],
    ] as const) {
      const draft = await app.inject({
        method: "POST",
        url: `/dev/v1/organizations/${orgA}/agents`,
        payload: { slug, name, version: "0.1.0" },
        headers: H(userA.cookie),
      });
      expect(draft.statusCode, draft.body).toBe(201);
      agentSlugs.push(slug);
    }

    const optIn = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/live-test-opt-in`,
      payload: { enabled: true },
      headers: H(userA.cookie),
    });
    expect(optIn.statusCode, optIn.body).toBe(200);
  }, T);

  it("H-1: putPart rejects oversized parts, out-of-range part numbers, and cumulative overflow", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    // totalSize 1.5 MiB with 1 MiB parts => exactly 2 valid part numbers.
    const session = await createUploadSession(db, {
      orgId: orgA,
      actorId: userA.id,
      filename: "probe.zip",
      totalSize: Math.floor(1.5 * MiB),
      partSize: MiB,
    });
    uploadIds.push(session.id);

    await expect(
      putPart(db, { orgId: orgA, uploadId: session.id, partNumber: 1, bytes: Buffer.alloc(MiB + 1, 7) }),
    ).rejects.toMatchObject({ status: 422, code: "part_too_large" });

    await expect(
      putPart(db, { orgId: orgA, uploadId: session.id, partNumber: 3, bytes: Buffer.from("x") }),
    ).rejects.toMatchObject({ status: 422, code: "part_out_of_range" });

    const first = await putPart(db, {
      orgId: orgA,
      uploadId: session.id,
      partNumber: 1,
      bytes: Buffer.alloc(MiB, 7),
    });
    expect(first.size).toBe(MiB);

    // 1 MiB already stored + another 1 MiB exceeds the declared 1.5 MiB total.
    await expect(
      putPart(db, { orgId: orgA, uploadId: session.id, partNumber: 2, bytes: Buffer.alloc(MiB, 9) }),
    ).rejects.toMatchObject({ status: 413, code: "payload_too_large" });
  }, T);

  it("H-1: sweepExpiredUploads deletes expired open sessions (rows + files)", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const session = await createUploadSession(db, {
      orgId: orgA,
      actorId: userA.id,
      filename: "stale.zip",
      totalSize: MiB,
      partSize: MiB,
    });
    uploadIds.push(session.id);
    await putPart(db, { orgId: orgA, uploadId: session.id, partNumber: 1, bytes: Buffer.from("stale") });
    await db
      .update(uploadSessions)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(uploadSessions.id, session.id));

    const root = process.env.UPLOAD_DIR?.trim() ? process.env.UPLOAD_DIR : UPLOAD_DIR;
    const dir = path.join(root, session.id);
    expect(existsSync(dir)).toBe(true);

    const result = await sweepExpiredUploads(db, new Date());
    expect(result.expiredSessionsDeleted).toBeGreaterThanOrEqual(1);
    const rows = await db.select({ id: uploadSessions.id }).from(uploadSessions).where(eq(uploadSessions.id, session.id));
    expect(rows.length).toBe(0);
    expect(existsSync(dir)).toBe(false);
  }, T);

  it("H-4: platform eval slugs are reserved (explicit and slugified)", async () => {
    const explicit = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/eval-suites`,
      payload: {
        name: "Shadow Core",
        slug: "core-tasks-v1",
        cases: [{ task: "Do a thing", expectContains: null }],
      },
      headers: H(userA.cookie),
    });
    expect(explicit.statusCode, explicit.body).toBe(422);
    expect(explicit.json()).toMatchObject({ status: 422, code: "platform_slug_reserved" });

    const derived = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/eval-suites`,
      payload: {
        name: "Safety Baseline V1",
        cases: [{ task: "Do a thing", expectContains: null }],
      },
      headers: H(userA.cookie),
    });
    expect(derived.statusCode, derived.body).toBe(422);
    expect(derived.json()).toMatchObject({ status: 422, code: "platform_slug_reserved" });
  }, T);

  it("H-2: resubmit deletes stale archive files; stored manifest is trust-normalized; audit binds archiveHash", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    const got = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${zipSlug}`,
      headers: H(userA.cookie),
    });
    expect(got.statusCode, got.body).toBe(200);
    const manifest = (got.json() as { manifest: Record<string, unknown> }).manifest;
    // Mutate ONLY trust-claim fields: normalization must reproduce the
    // draft exactly (any other change is a genuine version conflict).
    const mutated: Record<string, unknown> = {
      ...manifest,
      rating: 5,
      ratingCount: 999,
      successRate: 0.99,
      successSample: 500,
      runsCompleted: 42,
      evalSuites: [{ name: "fake-suite", version: "0.1.0", score: 1, date: "2026-01-01T00:00:00.000Z" }],
      publisher: {
        ...(manifest["publisher"] as Record<string, unknown>),
        name: "Inflated Publisher",
        verified: true,
      },
    };
    const envelope = signManifest(mutated, keyPair.privateKeyPem, keyId);
    const agentJson = strToU8(JSON.stringify(mutated));

    const zip1 = zipSync({
      "agent.json": agentJson,
      "entrypoint/a.js": strToU8('console.log("a");\n'),
    });
    const first = await submitRelease(db, {
      orgId: orgA,
      actorId: userA.id,
      source: { bytes: zip1 },
      envelope,
    });
    expect(first.status).toBe("stored");
    expect(first.state).toBe("submitted");
    expect(first.archiveHash).toBeTruthy();

    const agentId = await agentIdFor(zipSlug);
    const versionRows = await db
      .select()
      .from(agentVersions)
      .where(eq(agentVersions.agentId, agentId));
    expect(versionRows.length).toBe(1);
    const stored = versionRows[0]?.manifest as Record<string, unknown>;
    expect(stored["rating"]).toBeNull();
    expect(stored["ratingCount"]).toBe(0);
    expect(stored["successRate"]).toBeNull();
    expect(stored["successSample"]).toBe(0);
    expect(stored["runsCompleted"]).toBe(0);
    expect(stored["evalSuites"]).toEqual([]);
    const storedPub = stored["publisher"] as Record<string, unknown>;
    expect(storedPub["verified"]).toBe(false);
    expect(storedPub["name"]).not.toBe("Inflated Publisher");

    const filesOf = async (): Promise<string[]> => {
      const vid = versionRows[0]?.id ?? "";
      const rows = await db.select({ path: agentFiles.path }).from(agentFiles).where(eq(agentFiles.agentVersionId, vid));
      return rows.map((r) => r.path);
    };
    expect(await filesOf()).toContain("entrypoint/a.js");

    // Audit binds the submission to the exact archive bytes.
    const auditRows = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.actor, userA.id));
    const mine = auditRows.find(
      (r) => r.action === "release.submitted" && (r.inputSummary as Record<string, unknown>)?.["slug"] === zipSlug,
    );
    expect((mine?.inputSummary as Record<string, unknown>)?.["archiveHash"]).toBe(first.archiveHash);

    await transitionVersion(db, zipSlug, "0.1.0", "changes_requested", IMPORT_ACTOR);

    const zip2 = zipSync({
      "agent.json": agentJson,
      "entrypoint/b.js": strToU8('console.log("b");\n'),
    });
    const second = await submitRelease(db, {
      orgId: orgA,
      actorId: userA.id,
      source: { bytes: zip2 },
      envelope,
    });
    expect(second.status).toBe("stored");
    const paths = await filesOf();
    expect(paths).not.toContain("entrypoint/a.js");
    expect(paths).toContain("entrypoint/b.js");
  }, T);

  it("H-4: recorder eval result does not surface as a storefront score after publish", async () => {
    const suite = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/eval-suites`,
      payload: {
        name: "SEC Recorder Suite",
        slug: recorderSuiteSlug,
        cases: [{ task: "Say hello to the reviewer", expectContains: null }],
      },
      headers: H(userA.cookie),
    });
    expect(suite.statusCode, suite.body).toBe(201);

    const run = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${recSlug}/eval-runs`,
      payload: { suiteSlug: recorderSuiteSlug },
      headers: H(userA.cookie),
    });
    expect(run.statusCode, run.body).toBe(201);

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const agentId = await agentIdFor(recSlug);
    const resultRows = await db
      .select()
      .from(evalResults)
      .where(eq(evalResults.agentId, agentId));
    expect(resultRows.some((r) => r.suiteName === recorderSuiteSlug)).toBe(true);
    const runRows = await db.select().from(evalRuns).where(eq(evalRuns.agentId, agentId));
    expect(runRows.some((r) => (r.detail as { path?: unknown })?.path === "recorder")).toBe(true);

    await transitionVersion(db, recSlug, "0.1.0", "submitted", IMPORT_ACTOR);
    await transitionVersion(db, recSlug, "0.1.0", "published", IMPORT_ACTOR);

    const detail = await app.inject({ method: "GET", url: `/v1/agents/${recSlug}` });
    expect(detail.statusCode, detail.body).toBe(200);
    const body = detail.json() as { evalSuites?: Array<{ name: string }> };
    expect((body.evalSuites ?? []).map((s) => s.name)).not.toContain(recorderSuiteSlug);
  }, T);

  it("H-5: consumer run list/get excludes a developer_test playground run", async () => {
    const run = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${recSlug}/playground-runs`,
      payload: { task: "Consumer exclusion probe", mode: "dry-run" },
      headers: H(userA.cookie),
    });
    expect(run.statusCode, run.body).toBe(201);
    const runId = (run.json() as { runId: string }).runId;
    expect(runId).toBeTruthy();

    const list = await app.inject({
      method: "GET",
      url: `/v1/runs?workspaceId=${workspaceId}`,
      headers: H(userA.cookie),
    });
    expect(list.statusCode, list.body).toBe(200);
    const items = (list.json() as { items: Array<{ id: string }> }).items;
    expect(items.some((i) => i.id === runId)).toBe(false);

    const one = await app.inject({ method: "GET", url: `/v1/runs/${runId}`, headers: H(userA.cookie) });
    expect(one.statusCode, one.body).toBe(404);
  }, T);

  it("H-3: platform spend cap blocks live-test when the daily cap is exhausted", async () => {
    const prior = process.env.PLATFORM_RUN_DAILY_CAP_MINOR;
    process.env.PLATFORM_RUN_DAILY_CAP_MINOR = "0";
    try {
      const res = await app.inject({
        method: "POST",
        url: `/dev/v1/organizations/${orgA}/agents/${publishedSlug}/playground-runs`,
        payload: { task: "Cap probe", mode: "live-test", confirmLiveTest: true },
        headers: H(userA.cookie),
      });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({ code: "platform_spend_cap_exceeded" });
    } finally {
      if (prior === undefined) delete process.env.PLATFORM_RUN_DAILY_CAP_MINOR;
      else process.env.PLATFORM_RUN_DAILY_CAP_MINOR = prior;
    }
  }, T);
});
