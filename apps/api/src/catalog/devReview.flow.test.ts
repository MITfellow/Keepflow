import { afterAll, describe, expect, it } from "vitest";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { and, eq, inArray, or } from "drizzle-orm";
import type { AgentDetail } from "@agentstore/contracts";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agreementAcceptances,
  agents,
  agentVersions,
  appeals,
  auditEvents,
  evalResults,
  organizationDomains,
  organizationInvitations,
  organizationMembers,
  organizations,
  outboxEvents,
  publishers,
  reviewDecisions,
  reviewMessages,
  reviewerAccess,
  reviewerCredentials,
  runs,
  runEvents,
  sessions,
  strikes,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";
import { AGENT_SEEDS, buildManifest } from "../db/seed.js";
import { importPackage, transitionVersion } from "./service.js";
import { saveOrgDraft } from "./devListings.js";
import { publishDueScheduled } from "./reviewDecisions.js";

/**
 * Developer Portal review flows (D6) against the real database:
 * reviewer enrollment via the admin bootstrap endpoint, hand-built
 * WebAuthn (ES256 / fmt "none") registration + assertions verified
 * with node:crypto only, the mandatory-eval + widening approve gate,
 * reviewer<->publisher messaging, changes-requested -> new version
 * -> senior re-approval, staged rollout guardrail pause, rollback to
 * the prior published version, revoke/takedown (timed), and
 * strike -> appeal -> separation-of-duties. Skipped when
 * DATABASE_URL is unset. Requires migration 0023.
 *
 * The CBOR encoder below is test-only (attestation + COSE key); the
 * server-side decoder is catalog/reviewGate.ts decodeCbor.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const IMPORT_ACTOR = `d6-test-cli-${Date.now()}`;

/* ------------------------- minimal CBOR encoder ------------------------- */

function cborHead(major: number, arg: number): Buffer {
  if (arg < 24) return Buffer.from([(major << 5) | arg]);
  if (arg < 256) return Buffer.from([(major << 5) | 24, arg]);
  if (arg < 65536) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(arg, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(arg, 1);
  return b;
}

function cborEncode(value: unknown): Buffer {
  if (value === null) return Buffer.from([0xf6]);
  if (value === true) return Buffer.from([0xf5]);
  if (value === false) return Buffer.from([0xf4]);
  if (typeof value === "number") {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  }
  if (typeof value === "string") {
    const bytes = Buffer.from(value, "utf8");
    return Buffer.concat([cborHead(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([cborHead(2, value.length), value]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([cborHead(4, value.length), ...value.map(cborEncode)]);
  }
  if (value instanceof Map) {
    const parts = [cborHead(5, value.size)];
    for (const [k, v] of value) parts.push(cborEncode(k), cborEncode(v));
    return Buffer.concat(parts);
  }
  throw new Error("unsupported cbor test value");
}

/* ------------------------------ test keys ------------------------------ */

interface TestKey {
  privateKey: KeyObject;
  credentialId: string;
  credIdBytes: Buffer;
  x: Buffer;
  y: Buffer;
  signCount: number;
}

function makeKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" }) as unknown as { x: string; y: string };
  const credIdBytes = randomBytes(32);
  return {
    privateKey,
    credentialId: credIdBytes.toString("base64url"),
    credIdBytes,
    x: Buffer.from(jwk.x, "base64url"),
    y: Buffer.from(jwk.y, "base64url"),
    signCount: 0,
  };
}

function buildAttestation(key: TestKey, rpId = "localhost"): string {
  const cose = new Map<unknown, unknown>([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, key.x],
    [-3, key.y],
  ]);
  const credLen = Buffer.alloc(2);
  credLen.writeUInt16BE(key.credIdBytes.length, 0);
  const authData = Buffer.concat([
    createHash("sha256").update(rpId, "utf8").digest(),
    Buffer.from([0x05]), // UP | UV
    Buffer.alloc(4), // signCount 0 at registration
    Buffer.alloc(16), // aaguid zeros
    credLen,
    key.credIdBytes,
    cborEncode(cose),
  ]);
  const attestation = new Map<unknown, unknown>([
    ["fmt", "none"],
    ["attStmt", new Map()],
    ["authData", authData],
  ]);
  return cborEncode(attestation).toString("base64url");
}

/* --------------------------------- suite --------------------------------- */

describeDb("dev review (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  const agentSlugs: string[] = [];
  const workspaceIds: string[] = [];

  let admin = { id: "", cookie: "", email: "" };
  let reviewerStd = { id: "", cookie: "", email: "" };
  let reviewerSr = { id: "", cookie: "", email: "" };
  let reviewerSr2 = { id: "", cookie: "", email: "" };
  let publisher = { id: "", cookie: "", email: "" };
  let orgA = "";
  const T = 120_000;

  const slug = `d6-agent-${stamp}`;
  const publisherSlug = `d6-pub-${stamp}`;
  let agentId = "";
  let v1Id = "";
  let v1DecisionId = "";
  let v2Id = "";
  let v3Id = "";
  let v4Id = "";
  let strikeId = "";
  let appealId = "";

  const keyStd = makeKey();
  const keySr = makeKey();
  const keySr2 = makeKey();

  const H = (cookie: string) => ({ cookie });

  function nextEmail(tag: string): string {
    seq += 1;
    return `d6-${tag}-${stamp}-${seq}@example.invalid`;
  }

  async function makeUser(
    tag: string,
    role: "user" | "admin" = "user",
  ): Promise<{ id: string; email: string; cookie: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = nextEmail(tag);
    const [user] = await db
      .insert(users)
      .values({
        email,
        name: `D6 ${tag} ${seq}`,
        passwordHash: hashPassword("correct-horse-battery"),
        role,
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

  async function seedMandatoryEvals(forAgentId: string, version: string): Promise<void> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    for (const suiteName of ["core-tasks-v1", "safety-baseline-v1"]) {
      await db.insert(evalResults).values({
        agentId: forAgentId,
        version,
        suiteName,
        score: 9000,
        sampleSize: 5,
        detail: { source: "d6-flow-test" },
      });
    }
  }

  async function makeAssertion(cookie: string, key: TestKey): Promise<Record<string, string>> {
    const challengeRes = await app.inject({
      method: "POST",
      url: "/dev/v1/review/challenge",
      payload: {},
      headers: H(cookie),
    });
    expect(challengeRes.statusCode, challengeRes.body).toBe(200);
    const { challenge, rpId } = challengeRes.json() as { challenge: string; rpId: string };
    key.signCount += 1;
    const countBuf = Buffer.alloc(4);
    countBuf.writeUInt32BE(key.signCount, 0);
    const authData = Buffer.concat([
      createHash("sha256").update(rpId, "utf8").digest(),
      Buffer.from([0x05]), // UP | UV
      countBuf,
    ]);
    const clientDataJSON = JSON.stringify({
      type: "webauthn.get",
      challenge,
      origin: "http://localhost:3301",
      crossOrigin: false,
    });
    const clientHash = createHash("sha256").update(clientDataJSON, "utf8").digest();
    const signature = cryptoSign("sha256", Buffer.concat([authData, clientHash]), key.privateKey);
    return {
      credentialId: key.credentialId,
      authenticatorData: authData.toString("base64url"),
      clientDataJSON: Buffer.from(clientDataJSON, "utf8").toString("base64url"),
      signature: signature.toString("base64url"),
      challenge,
    };
  }

  async function postWithAssertion(
    urlPath: string,
    cookie: string,
    key: TestKey,
    payload: Record<string, unknown>,
  ) {
    const assertion = await makeAssertion(cookie, key);
    return app.inject({
      method: "POST",
      url: urlPath,
      payload: { ...payload, assertion },
      headers: H(cookie),
    });
  }

  function publishedManifest(): AgentDetail {
    const seed = AGENT_SEEDS[0];
    if (!seed) throw new Error("seed missing");
    const m = buildManifest(seed, "publisher-uuid-1", {
      slug: publisherSlug,
      name: "D6 Test Publisher",
      verified: false,
      bio: "",
    });
    m.slug = slug;
    m.id = slug;
    m.avatarSeed = slug;
    m.version = "1.0.0";
    m.versions = [
      { version: "1.0.0", publishedAt: "2026-01-01T00:00:00.000Z", changelog: "Initial published version.", current: true },
    ];
    m.evalSuites = m.evalSuites.map((s) => ({ ...s, version: "1.0.0" }));
    return m;
  }

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        await db.delete(appeals).where(inArray(appeals.organizationId, orgIds));
        await db.delete(strikes).where(inArray(strikes.organizationId, orgIds));
        await db.delete(outboxEvents).where(inArray(outboxEvents.organizationId, orgIds));
      }
      const agentRows = agentSlugs.length
        ? await db.select({ id: agents.id }).from(agents).where(inArray(agents.slug, agentSlugs))
        : [];
      const agentIds = agentRows.map((r) => r.id);
      if (agentIds.length) {
        const versionRows = await db
          .select({ id: agentVersions.id })
          .from(agentVersions)
          .where(inArray(agentVersions.agentId, agentIds));
        const versionIds = versionRows.map((r) => r.id);
        if (versionIds.length) {
          const decisionRows = await db
            .select({ id: reviewDecisions.id })
            .from(reviewDecisions)
            .where(inArray(reviewDecisions.agentVersionId, versionIds));
          const decisionIds = decisionRows.map((r) => r.id);
          if (decisionIds.length) {
            await db.delete(reviewMessages).where(inArray(reviewMessages.decisionId, decisionIds));
            await db.delete(reviewDecisions).where(inArray(reviewDecisions.id, decisionIds));
          }
        }
        const runClauses = [inArray(runs.agentId, agentIds)];
        if (workspaceIds.length) runClauses.push(inArray(runs.workspaceId, workspaceIds));
        const runRows = await db.select({ id: runs.id }).from(runs).where(or(...runClauses));
        const runIds = runRows.map((r) => r.id);
        if (runIds.length) {
          await db.delete(runEvents).where(inArray(runEvents.runId, runIds));
          await db.delete(runs).where(inArray(runs.id, runIds));
        }
        await db.delete(evalResults).where(inArray(evalResults.agentId, agentIds));
        if (versionIds.length) {
          await db.delete(agentVersions).where(inArray(agentVersions.id, versionIds));
        }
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
        await db.delete(reviewerCredentials).where(inArray(reviewerCredentials.userId, userIds));
        await db.delete(reviewerAccess).where(inArray(reviewerAccess.userId, userIds));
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

  it("setup: users, org, submitted v1 imported, mandatory evals seeded", async () => {
    admin = await makeUser("admin", "admin");
    reviewerStd = await makeUser("revstd");
    reviewerSr = await makeUser("revsr");
    reviewerSr2 = await makeUser("revsr2");
    publisher = await makeUser("pub");

    const orgRes = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: `D6 Org ${stamp}`, countryRegion: "US" },
      headers: H(publisher.cookie),
    });
    expect(orgRes.statusCode, orgRes.body).toBe(201);
    orgA = (orgRes.json() as { id: string }).id;
    orgIds.push(orgA);

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const wsRows = await db
      .insert(workspaces)
      .values({ name: `D6 Workspace ${stamp}`, ownerId: publisher.id })
      .returning({ id: workspaces.id });
    if (wsRows[0]) {
      workspaceIds.push(wsRows[0].id);
      await db.insert(workspaceMembers).values({ workspaceId: wsRows[0].id, userId: publisher.id, role: "owner" });
    }

    const imported = await importPackage(db, publishedManifest(), { actor: IMPORT_ACTOR });
    expect(imported.status).toBe("imported");
    expect(imported.state).toBe("submitted");
    agentSlugs.push(slug);
    await db.update(publishers).set({ organizationId: orgA }).where(eq(publishers.slug, publisherSlug));

    const agentRows = await db.select().from(agents).where(eq(agents.slug, slug));
    agentId = agentRows[0]?.id ?? "";
    expect(agentId).toBeTruthy();
    const vRows = await db
      .select()
      .from(agentVersions)
      .where(and(eq(agentVersions.agentId, agentId), eq(agentVersions.version, "1.0.0")));
    v1Id = vRows[0]?.id ?? "";
    expect(v1Id).toBeTruthy();
    await seedMandatoryEvals(agentId, "1.0.0");
  }, T);

  it("non-reviewer queue -> 403 reviewer_not_enrolled; admin provisions reviewers, non-admin cannot", async () => {
    const queue = await app.inject({
      method: "GET",
      url: "/dev/v1/review/queue",
      headers: H(publisher.cookie),
    });
    expect(queue.statusCode, queue.body).toBe(403);
    expect(queue.json()).toMatchObject({ code: "reviewer_not_enrolled" });

    const forbidden = await app.inject({
      method: "POST",
      url: "/dev/v1/internal/reviewers",
      payload: { email: reviewerStd.email, tier: "standard" },
      headers: H(publisher.cookie),
    });
    expect(forbidden.statusCode, forbidden.body).toBe(403);

    for (const [rev, tier] of [
      [reviewerStd, "standard"],
      [reviewerSr, "senior"],
      [reviewerSr2, "senior"],
    ] as const) {
      const res = await app.inject({
        method: "POST",
        url: "/dev/v1/internal/reviewers",
        payload: { email: rev.email, tier },
        headers: H(admin.cookie),
      });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toMatchObject({ userId: rev.id, tier, enabled: true });
    }

    const okQueue = await app.inject({
      method: "GET",
      url: "/dev/v1/review/queue",
      headers: H(reviewerStd.cookie),
    });
    expect(okQueue.statusCode, okQueue.body).toBe(200);
    const items = (okQueue.json() as { items: unknown[] }).items;
    expect(Array.isArray(items)).toBe(true);
  }, T);

  it("decision without a hardware assertion -> 403 hardware_key_invalid", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/dev/v1/review/decisions/${v1Id}`,
      payload: { decision: "approve", publicMessage: "Looks good" },
      headers: H(reviewerStd.cookie),
    });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json()).toMatchObject({ code: "hardware_key_invalid" });
  }, T);

  it("registers hardware credentials for all reviewers", async () => {
    for (const [rev, key] of [
      [reviewerStd, keyStd],
      [reviewerSr, keySr],
      [reviewerSr2, keySr2],
    ] as const) {
      const res = await app.inject({
        method: "POST",
        url: "/dev/v1/review/credentials",
        payload: { attestationObjectB64u: buildAttestation(key), label: "test key" },
        headers: H(rev.cookie),
      });
      expect(res.statusCode, res.body).toBe(201);
      expect(res.json()).toMatchObject({ credentialId: key.credentialId });
    }
  }, T);

  it("standard reviewer approves v1 (no widening, evals seeded) -> published + decision + outbox; detail live", async () => {
    const res = await postWithAssertion(`/dev/v1/review/decisions/${v1Id}`, reviewerStd.cookie, keyStd, {
      decision: "approve",
      publicMessage: "Looks good",
      internalNotes: "internal only note",
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      state: string;
      decision: string;
      decisionId: string;
      requiresReapproval: boolean;
      unchanged: boolean;
    };
    expect(body.state).toBe("published");
    expect(body.decision).toBe("published");
    expect(body.unchanged).toBe(false);
    expect(body.requiresReapproval).toBe(false);
    v1DecisionId = body.decisionId;
    expect(v1DecisionId).toBeTruthy();

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const vRows = await db.select().from(agentVersions).where(eq(agentVersions.id, v1Id));
    expect(vRows[0]?.state).toBe("published");
    expect(vRows[0]?.rolloutPercent).toBe(100);
    expect(vRows[0]?.rolloutState).toBe("full");
    const dRows = await db.select().from(reviewDecisions).where(eq(reviewDecisions.id, v1DecisionId));
    expect(dRows[0]?.decision).toBe("published");
    const outRows = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.aggregateId, v1Id), eq(outboxEvents.eventType, "version.published")));
    expect(outRows.length).toBe(1);

    const detail = await app.inject({ method: "GET", url: `/v1/agents/${slug}` });
    expect(detail.statusCode, detail.body).toBe(200);
    expect((detail.json() as { version: string }).version).toBe("1.0.0");
  }, T);

  it("double-approve is idempotent: unchanged 200, still one published outbox event", async () => {
    const res = await postWithAssertion(`/dev/v1/review/decisions/${v1Id}`, reviewerStd.cookie, keyStd, {
      decision: "approve",
      publicMessage: "Again",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ state: "published", unchanged: true });

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const outRows = await db
      .select()
      .from(outboxEvents)
      .where(and(eq(outboxEvents.aggregateId, v1Id), eq(outboxEvents.eventType, "version.published")));
    expect(outRows.length).toBe(1);
  }, T);

  it("reviewer<->publisher thread on the decision; publisher never sees internal notes", async () => {
    const reply = await postWithAssertion(
      `/dev/v1/review/decisions/${v1DecisionId}/messages`,
      reviewerSr.cookie,
      keySr,
      { body: "Reviewer follow-up question" },
    );
    expect(reply.statusCode, reply.body).toBe(201);

    const pubMsg = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/review-decisions/${v1DecisionId}/messages`,
      payload: { body: "Publisher answer" },
      headers: H(publisher.cookie),
    });
    expect(pubMsg.statusCode, pubMsg.body).toBe(201);

    const list = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/review-decisions`,
      headers: H(publisher.cookie),
    });
    expect(list.statusCode, list.body).toBe(200);
    const items = (list.json() as { items: Array<Record<string, unknown>> }).items;
    const item = items.find((i) => i.id === v1DecisionId);
    expect(item).toBeTruthy();
    expect(item?.["internalNotes"]).toBeUndefined();
    expect(JSON.stringify(item)).not.toContain("internal only note");
    const messages = item?.["messages"] as Array<{ body: string; authorKind: string }>;
    expect(messages.map((m) => m.body)).toContain("Reviewer follow-up question");
    expect(messages.map((m) => m.body)).toContain("Publisher answer");
  }, T);

  it("changes_requested on v2, then publisher creates v3 via endpoint; widening forces senior tier", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    const createdV2 = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/versions`,
      payload: { version: "2.0.0" },
      headers: H(publisher.cookie),
    });
    expect(createdV2.statusCode, createdV2.body).toBe(201);
    v2Id = (createdV2.json() as { id: string }).id;
    expect(v2Id).toBeTruthy();
    await transitionVersion(db, slug, "2.0.0", "submitted", IMPORT_ACTOR);
    await seedMandatoryEvals(agentId, "2.0.0");

    const cr = await postWithAssertion(`/dev/v1/review/decisions/${v2Id}`, reviewerSr.cookie, keySr, {
      decision: "changes_requested",
      publicMessage: "Please tighten the listing copy",
    });
    expect(cr.statusCode, cr.body).toBe(200);
    expect(cr.json()).toMatchObject({ state: "changes_requested", decision: "changes_requested" });

    // Publisher ships the fix as a NEW version (never edits v2 in place).
    const createdV3 = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/versions`,
      payload: { version: "3.0.0" },
      headers: H(publisher.cookie),
    });
    expect(createdV3.statusCode, createdV3.body).toBe(201);
    const v3Body = createdV3.json() as { id: string; contentHash: string; manifest: AgentDetail };
    v3Id = v3Body.id;

    const widened: AgentDetail = {
      ...v3Body.manifest,
      defaultApprovalMode: "ask_risky",
      permissions: [
        ...v3Body.manifest.permissions,
        {
          scope: "email.send",
          resourcePattern: "*",
          risk: "high",
          justification: "Send email on behalf of the user when explicitly asked.",
          alwaysRequiresApproval: true,
        },
      ],
    };
    const saved = await saveOrgDraft(db, {
      orgId: orgA,
      actorId: publisher.id,
      slug,
      version: "3.0.0",
      manifest: widened,
      baseContentHash: v3Body.contentHash,
    });
    expect(saved.unchanged).toBe(false);

    await transitionVersion(db, slug, "3.0.0", "submitted", IMPORT_ACTOR);
    await seedMandatoryEvals(agentId, "3.0.0");

    const stdAttempt = await postWithAssertion(`/dev/v1/review/decisions/${v3Id}`, reviewerStd.cookie, keyStd, {
      decision: "approve",
      publicMessage: "widening attempt by standard",
    });
    expect(stdAttempt.statusCode, stdAttempt.body).toBe(403);
    expect(stdAttempt.json()).toMatchObject({ code: "senior_tier_required" });

    const srApprove = await postWithAssertion(`/dev/v1/review/decisions/${v3Id}`, reviewerSr.cookie, keySr, {
      decision: "approve",
      publicMessage: "Senior approved the widening",
    });
    expect(srApprove.statusCode, srApprove.body).toBe(200);
    const srBody = srApprove.json() as { state: string; requiresReapproval: boolean; decisionId: string };
    expect(srBody.state).toBe("published");
    expect(srBody.requiresReapproval).toBe(true);

    const dRows = await db.select().from(reviewDecisions).where(eq(reviewDecisions.id, srBody.decisionId));
    expect(dRows[0]?.requiresReapproval).toBe(true);

    const detail = await app.inject({ method: "GET", url: `/v1/agents/${slug}` });
    expect(detail.statusCode, detail.body).toBe(200);
    expect((detail.json() as { version: string }).version).toBe("3.0.0");
  }, T);

  it("approve without mandatory evals -> 422; scheduled approve publishes when due", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    const createdV4 = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/versions`,
      payload: { version: "4.0.0" },
      headers: H(publisher.cookie),
    });
    expect(createdV4.statusCode, createdV4.body).toBe(201);
    v4Id = (createdV4.json() as { id: string }).id;
    await transitionVersion(db, slug, "4.0.0", "submitted", IMPORT_ACTOR);

    const tooEarly = await postWithAssertion(`/dev/v1/review/decisions/${v4Id}`, reviewerSr.cookie, keySr, {
      decision: "approve",
      publicMessage: "no evals yet",
    });
    expect(tooEarly.statusCode, tooEarly.body).toBe(422);
    expect(tooEarly.json()).toMatchObject({ code: "mandatory_evals_missing" });

    await seedMandatoryEvals(agentId, "4.0.0");
    const scheduledAt = new Date(Date.now() + 60_000);
    const scheduled = await postWithAssertion(`/dev/v1/review/decisions/${v4Id}`, reviewerSr.cookie, keySr, {
      decision: "approve",
      publicMessage: "approved, publish later",
      scheduledAt: scheduledAt.toISOString(),
    });
    expect(scheduled.statusCode, scheduled.body).toBe(200);
    expect(scheduled.json()).toMatchObject({ state: "submitted", decision: "scheduled" });

    const pending = await db.select().from(agentVersions).where(eq(agentVersions.id, v4Id));
    expect(pending[0]?.state).toBe("submitted");
    expect(pending[0]?.scheduledPublishAt).toBeTruthy();

    const swept = await publishDueScheduled(db, new Date(Date.now() + 120_000));
    expect(swept.versionIds).toContain(v4Id);
    const done = await db.select().from(agentVersions).where(eq(agentVersions.id, v4Id));
    expect(done[0]?.state).toBe("published");
    const sysDecisions = await db
      .select()
      .from(reviewDecisions)
      .where(and(eq(reviewDecisions.agentVersionId, v4Id), eq(reviewDecisions.decision, "published")));
    expect(sysDecisions.some((d) => d.reviewerUserId === null)).toBe(true);

    // The sweep ran on a simulated future clock, so v4's publishedAt is
    // ~2 minutes ahead of wall time and would outrank the later real
    // rollback stamp. Re-stamp it to wall time as fixture hygiene.
    await db
      .update(agentVersions)
      .set({ publishedAt: new Date() })
      .where(eq(agentVersions.id, v4Id));
  }, T);

  it("staged rollout at 10%, then guardrail trips on failed runs and pauses", async () => {
    const staged = await postWithAssertion(`/dev/v1/review/releases/${v3Id}/rollout`, reviewerSr.cookie, keySr, {
      percent: 10,
    });
    expect(staged.statusCode, staged.body).toBe(200);
    expect(staged.json()).toMatchObject({ percent: 10, rolloutState: "staged", tripped: false });

    const db = getDb(url);
    if (!db) throw new Error("db missing");
    expect(workspaceIds[0]).toBeTruthy();
    for (let i = 0; i < 5; i += 1) {
      await db.insert(runs).values({
        workspaceId: workspaceIds[0] as string,
        agentId,
        task: `d6 failing run ${i}`,
        status: "failed",
        costMinor: 0,
      });
    }

    const check = await postWithAssertion(
      `/dev/v1/review/releases/${v3Id}/rollout/guardrail-check`,
      reviewerSr.cookie,
      keySr,
      {},
    );
    expect(check.statusCode, check.body).toBe(200);
    const checkBody = check.json() as { tripped: boolean; reason?: string; rolloutState: string; failedCount: number };
    expect(checkBody.tripped).toBe(true);
    expect(checkBody.reason).toBe("error_rate_high");
    expect(checkBody.failedCount).toBeGreaterThanOrEqual(5);
    expect(checkBody.rolloutState).toBe("paused");

    const vRows = await db.select().from(agentVersions).where(eq(agentVersions.id, v3Id));
    expect(vRows[0]?.rolloutState).toBe("paused");
  }, T);

  it("rollback to v1 makes v1 the live public version", async () => {
    const res = await postWithAssertion(`/dev/v1/review/agents/${slug}/rollback`, reviewerSr.cookie, keySr, {
      toVersion: "1.0.0",
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ slug, toVersion: "1.0.0" });

    const detail = await app.inject({ method: "GET", url: `/v1/agents/${slug}` });
    expect(detail.statusCode, detail.body).toBe(200);
    expect((detail.json() as { version: string }).version).toBe("1.0.0");
  }, T);

  it("revoke removes the agent from public reads", async () => {
    const res = await postWithAssertion(`/dev/v1/review/agents/${slug}/revoke`, reviewerSr.cookie, keySr, {
      reason: "Revoked for test: policy violation",
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { revoked: boolean; versionsSuspended: number };
    expect(body.revoked).toBe(true);
    expect(body.versionsSuspended).toBeGreaterThanOrEqual(1);

    const detail = await app.inject({ method: "GET", url: `/v1/agents/${slug}` });
    expect(detail.statusCode, detail.body).toBe(404);
  }, T);

  it("takedown completes well under 10s and removes the agent publicly", async () => {
    // Fixture restore so takedown has a live version to remove: the
    // revoke above suspended everything; put v1 back live directly.
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await db.update(agents).set({ suspended: false }).where(eq(agents.id, agentId));
    await db
      .update(agentVersions)
      .set({ state: "published", publishedAt: new Date() })
      .where(eq(agentVersions.id, v1Id));
    const live = await app.inject({ method: "GET", url: `/v1/agents/${slug}` });
    expect(live.statusCode, live.body).toBe(200);

    const started = Date.now();
    const res = await postWithAssertion(`/dev/v1/review/agents/${slug}/takedown`, reviewerSr.cookie, keySr, {
      reason: "Takedown for test",
    });
    const elapsedMs = Date.now() - started;
    expect(res.statusCode, res.body).toBe(200);
    expect(elapsedMs).toBeLessThan(10_000);

    const detail = await app.inject({ method: "GET", url: `/v1/agents/${slug}` });
    expect(detail.statusCode, detail.body).toBe(404);
    const dRows = await db
      .select()
      .from(reviewDecisions)
      .where(and(eq(reviewDecisions.agentVersionId, v1Id), eq(reviewDecisions.decision, "suspended")));
    expect(dRows.length).toBeGreaterThanOrEqual(1);
  }, T);

  it("strike -> appeal -> issuer blocked by separation of duties, other senior overturns", async () => {
    const strike = await postWithAssertion(
      `/dev/v1/review/organizations/${orgA}/strikes`,
      reviewerSr.cookie,
      keySr,
      { reason: "Misleading listing claim", agentSlug: slug },
    );
    expect(strike.statusCode, strike.body).toBe(201);
    strikeId = (strike.json() as { id: string }).id;
    expect(strikeId).toBeTruthy();

    const pubStrikes = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgA}/agents/${slug}/strikes`,
      headers: H(publisher.cookie),
    });
    expect(pubStrikes.statusCode, pubStrikes.body).toBe(200);
    const strikeItems = (pubStrikes.json() as { items: Array<{ id: string }> }).items;
    expect(strikeItems.some((s) => s.id === strikeId)).toBe(true);

    const appealRes = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/strikes/${strikeId}/appeals`,
      payload: { body: "The claim was corrected; please reconsider." },
      headers: H(publisher.cookie),
    });
    expect(appealRes.statusCode, appealRes.body).toBe(201);
    const appealBody = appealRes.json() as { id: string; status: string };
    appealId = appealBody.id;
    expect(appealBody.status).toBe("open");

    const queue = await app.inject({
      method: "GET",
      url: "/dev/v1/review/appeals",
      headers: H(reviewerSr2.cookie),
    });
    expect(queue.statusCode, queue.body).toBe(200);
    const queueItems = (queue.json() as { items: Array<{ id: string }> }).items;
    expect(queueItems.some((a) => a.id === appealId)).toBe(true);

    const byIssuer = await postWithAssertion(
      `/dev/v1/review/appeals/${appealId}/decide`,
      reviewerSr.cookie,
      keySr,
      { outcome: "uphold", decisionMessage: "Issuer deciding own strike" },
    );
    expect(byIssuer.statusCode, byIssuer.body).toBe(403);
    expect(byIssuer.json()).toMatchObject({ code: "separation_of_duties" });

    const byOther = await postWithAssertion(
      `/dev/v1/review/appeals/${appealId}/decide`,
      reviewerSr2.cookie,
      keySr2,
      { outcome: "overturn", decisionMessage: "Corrected listing; strike overturned." },
    );
    expect(byOther.statusCode, byOther.body).toBe(200);
    expect(byOther.json()).toMatchObject({ status: "decided", outcome: "overturn" });
  }, T);
});
