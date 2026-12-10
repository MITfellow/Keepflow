import { afterAll, describe, expect, it } from "vitest";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { inArray, or } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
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
  outboxEvents,
  publishers,
  reviewerAccess,
  reviewerCredentials,
  runEvents,
  runs,
  sessions,
  uploadSessions,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";
import { deleteUploadFiles } from "./uploads.js";

/**
 * Portal D13 hardening abuse simulations (live DB): Bearer token
 * spraying trips the per-IP spray bucket (401s, then 429
 * rate_limited), an oversized upload part is rejected (422 part_
 * too_large, H-1) and session churn hits the 5-active-session quota
 * (429 upload_quota_exceeded), an eval-run bomb trips the 6/min/org
 * portal eval bucket (429 rate_limited), and review
 * social-engineering fails closed (non-enrolled queue 403, botched
 * assertion signature 403 hardware_key_invalid, reused challenge
 * 403 on second use). Skipped when DATABASE_URL is unset.
 *
 * Under VITEST the rate limiter uses the per-app-instance memory
 * store, so bucket state is deterministic within this suite's app.
 * The WebAuthn CBOR/assertion helpers are the minimal copies from
 * devReview.flow.test.ts (D6 pattern).
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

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

describeDb("portal D13 abuse simulations (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];
  const agentSlugs: string[] = [];
  const uploadIds: string[] = [];
  const workspaceIds: string[] = [];

  let publisher = { id: "", cookie: "", email: "" };
  let admin = { id: "", cookie: "", email: "" };
  let reviewer = { id: "", cookie: "", email: "" };
  let orgA = "";
  const T = 120_000;

  const draftSlug = `d13-draft-${stamp}`;
  const key = makeKey();
  const missingVersionId = randomUUID();

  const H = (cookie: string) => ({ cookie });

  function nextEmail(tag: string): string {
    seq += 1;
    return `d13-${tag}-${stamp}-${seq}@example.invalid`;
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
        name: `D13 ${tag} ${seq}`,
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

  async function makeAssertion(cookie: string, k: TestKey): Promise<Record<string, string>> {
    const challengeRes = await app.inject({
      method: "POST",
      url: "/dev/v1/review/challenge",
      payload: {},
      headers: H(cookie),
    });
    expect(challengeRes.statusCode, challengeRes.body).toBe(200);
    const { challenge, rpId } = challengeRes.json() as { challenge: string; rpId: string };
    k.signCount += 1;
    const countBuf = Buffer.alloc(4);
    countBuf.writeUInt32BE(k.signCount, 0);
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
    const signature = cryptoSign("sha256", Buffer.concat([authData, clientHash]), k.privateKey);
    return {
      credentialId: k.credentialId,
      authenticatorData: authData.toString("base64url"),
      clientDataJSON: Buffer.from(clientDataJSON, "utf8").toString("base64url"),
      signature: signature.toString("base64url"),
      challenge,
    };
  }

  afterAll(async () => {
    for (const id of uploadIds) {
      await deleteUploadFiles(id).catch(() => undefined);
    }
    const db = getDb(url);
    if (db) {
      // Recorder runs reference agents + workspaces: delete runs first.
      const runClauses = [];
      if (orgIds.length) runClauses.push(inArray(runs.organizationId, orgIds));
      if (workspaceIds.length) runClauses.push(inArray(runs.workspaceId, workspaceIds));
      if (agentSlugs.length) {
        const agentIdRows = await db
          .select({ id: agents.id })
          .from(agents)
          .where(inArray(agents.slug, agentSlugs));
        const ids = agentIdRows.map((r) => r.id);
        if (ids.length) runClauses.push(inArray(runs.agentId, ids));
      }
      if (runClauses.length) {
        const runRows = await db.select({ id: runs.id }).from(runs).where(or(...runClauses));
        const runIds = runRows.map((r) => r.id);
        if (runIds.length) {
          await db.delete(runEvents).where(inArray(runEvents.runId, runIds));
          await db.delete(runs).where(inArray(runs.id, runIds));
        }
      }
      const agentRows = agentSlugs.length
        ? await db.select({ id: agents.id }).from(agents).where(inArray(agents.slug, agentSlugs))
        : [];
      const agentIds = agentRows.map((r) => r.id);
      if (agentIds.length) {
        await db.delete(evalResults).where(inArray(evalResults.agentId, agentIds));
        await db.delete(evalRuns).where(inArray(evalRuns.agentId, agentIds));
        await db.delete(listingPreviewTokens).where(inArray(listingPreviewTokens.agentId, agentIds));
        await db.delete(agentVersions).where(inArray(agentVersions.agentId, agentIds));
        await db.delete(agents).where(inArray(agents.id, agentIds));
      }
      if (orgIds.length) {
        await db.delete(outboxEvents).where(inArray(outboxEvents.organizationId, orgIds));
        await db.delete(uploadSessions).where(inArray(uploadSessions.organizationId, orgIds));
        await db.delete(evalRuns).where(inArray(evalRuns.organizationId, orgIds));
        await db.delete(evalSuites).where(inArray(evalSuites.organizationId, orgIds));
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
      if (workspaceIds.length) {
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, workspaceIds));
        await db.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
      }
      if (userIds.length) {
        await db.delete(reviewerCredentials).where(inArray(reviewerCredentials.userId, userIds));
        await db.delete(reviewerAccess).where(inArray(reviewerAccess.userId, userIds));
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  it("setup: publisher/admin/reviewer users, org, draft agent", async () => {
    publisher = await makeUser("pub");
    admin = await makeUser("admin", "admin");
    reviewer = await makeUser("rev");

    const orgRes = await app.inject({
      method: "POST",
      url: "/dev/v1/organizations",
      payload: { name: `D13 Org ${stamp}`, countryRegion: "US" },
      headers: H(publisher.cookie),
    });
    expect(orgRes.statusCode, orgRes.body).toBe(201);
    orgA = (orgRes.json() as { id: string }).id;
    orgIds.push(orgA);

    // Eval runs resolve the actor's workspace (422 no_workspace otherwise;
    // same direct-insert fixture as devEvals.flow.test.ts).
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const [ws] = await db
      .insert(workspaces)
      .values({ name: `D13 Workspace ${stamp}`, ownerId: publisher.id })
      .returning({ id: workspaces.id });
    if (!ws) throw new Error("workspace insert failed");
    workspaceIds.push(ws.id);
    await db
      .insert(workspaceMembers)
      .values({ workspaceId: ws.id, userId: publisher.id, role: "owner" });

    const draft = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/agents`,
      payload: { slug: draftSlug, name: "D13 Draft Agent", version: "0.1.0" },
      headers: H(publisher.cookie),
    });
    expect(draft.statusCode, draft.body).toBe(201);
    agentSlugs.push(draftSlug);
  }, T);

  it("token spraying: 30 invalid Bearer attempts 401, then 429 rate_limited", async () => {
    const sprayOrg = randomUUID();
    const statuses: number[] = [];
    let lastBody = "";
    let lastRetryAfter: unknown;
    for (let i = 0; i < 35; i += 1) {
      const res = await app.inject({
        method: "GET",
        url: `/dev/v1/organizations/${sprayOrg}/releases`,
        headers: { authorization: "Bearer sprayed-invalid-token" },
      });
      statuses.push(res.statusCode);
      lastBody = res.body;
      lastRetryAfter = res.headers["retry-after"];
    }
    expect(statuses.slice(0, 30)).toEqual(new Array<number>(30).fill(401));
    expect(statuses.slice(30)).toEqual(new Array<number>(5).fill(429));
    expect(JSON.parse(lastBody) as unknown).toMatchObject({ error: { code: "rate_limited" } });
    expect(typeof lastRetryAfter).toBe("string");
    expect(Number(lastRetryAfter)).toBeGreaterThanOrEqual(1);
  }, T);

  it("upload bomb: oversized part 422 part_too_large; session churn hits upload quota", async () => {
    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/uploads`,
      payload: { filename: "bomb.zip", totalSize: 512 * 1024 * 1024 },
      headers: H(publisher.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const bomb = created.json() as { id: string; partSize: number };
    uploadIds.push(bomb.id);

    const oversized = Buffer.alloc(bomb.partSize + 1, 0x61);
    const put = await app.inject({
      method: "PUT",
      url: `/dev/v1/organizations/${orgA}/uploads/${bomb.id}/parts/1`,
      headers: { ...H(publisher.cookie), "content-type": "application/octet-stream" },
      payload: oversized,
    });
    expect(put.statusCode, put.body).toBe(422);
    expect(put.json()).toMatchObject({ status: 422, code: "part_too_large" });

    // Bomb session is active #1; four more opens fill the quota (5).
    for (let i = 0; i < 4; i += 1) {
      const res = await app.inject({
        method: "POST",
        url: `/dev/v1/organizations/${orgA}/uploads`,
        payload: { filename: `churn-${i}.zip`, totalSize: 1024 },
        headers: H(publisher.cookie),
      });
      expect(res.statusCode, res.body).toBe(201);
      uploadIds.push((res.json() as { id: string }).id);
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const denied = await app.inject({
        method: "POST",
        url: `/dev/v1/organizations/${orgA}/uploads`,
        payload: { filename: "overflow.zip", totalSize: 1024 },
        headers: H(publisher.cookie),
      });
      expect(denied.statusCode, denied.body).toBe(429);
      expect(denied.json()).toMatchObject({ code: "upload_quota_exceeded" });
    }
  }, T);

  it("eval bomb: 7th eval-run POST in a minute trips the 6/min/org bucket", async () => {
    const suite = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgA}/eval-suites`,
      payload: {
        name: `D13 Tiny ${stamp}`,
        cases: [{ task: "Say hello to the user", expectContains: null }],
      },
      headers: H(publisher.cookie),
    });
    expect(suite.statusCode, suite.body).toBe(201);
    const suiteSlug = (suite.json() as { slug: string }).slug;
    expect(suiteSlug).toBeTruthy();

    const statuses: number[] = [];
    let lastBody = "";
    let lastRetryAfter: unknown;
    for (let i = 0; i < 8; i += 1) {
      const res = await app.inject({
        method: "POST",
        url: `/dev/v1/organizations/${orgA}/agents/${draftSlug}/eval-runs`,
        payload: { suiteSlug },
        headers: H(publisher.cookie),
      });
      statuses.push(res.statusCode);
      lastBody = res.body;
      lastRetryAfter = res.headers["retry-after"];
      if (i === 0) {
        expect(res.statusCode, res.body).toBe(201);
        expect((res.json() as { id: string }).id).toBeTruthy();
      }
    }
    expect(statuses.slice(0, 6)).toEqual(new Array<number>(6).fill(201));
    expect(statuses.slice(6)).toEqual(new Array<number>(2).fill(429));
    expect(JSON.parse(lastBody) as unknown).toMatchObject({ error: { code: "rate_limited" } });
    expect(typeof lastRetryAfter).toBe("string");
    expect(Number(lastRetryAfter)).toBeGreaterThanOrEqual(1);
  }, T);

  it("review social-engineering: unenrolled queue, botched signature, reused challenge all 403", async () => {
    const queue = await app.inject({
      method: "GET",
      url: "/dev/v1/review/queue",
      headers: H(publisher.cookie),
    });
    expect(queue.statusCode, queue.body).toBe(403);
    expect(queue.json()).toMatchObject({ code: "reviewer_not_enrolled" });

    const provisioned = await app.inject({
      method: "POST",
      url: "/dev/v1/internal/reviewers",
      payload: { email: reviewer.email, tier: "standard" },
      headers: H(admin.cookie),
    });
    expect(provisioned.statusCode, provisioned.body).toBe(201);

    const registered = await app.inject({
      method: "POST",
      url: "/dev/v1/review/credentials",
      payload: { attestationObjectB64u: buildAttestation(key), label: "d13 test key" },
      headers: H(reviewer.cookie),
    });
    expect(registered.statusCode, registered.body).toBe(201);
    expect(registered.json()).toMatchObject({ credentialId: key.credentialId });

    // A forged signature on a fresh challenge still fails closed.
    const botched = await makeAssertion(reviewer.cookie, key);
    botched["signature"] = Buffer.alloc(64, 7).toString("base64url");
    const forged = await app.inject({
      method: "POST",
      url: `/dev/v1/review/decisions/${missingVersionId}`,
      payload: { decision: "approve", publicMessage: "Trust me, ship it", assertion: botched },
      headers: H(reviewer.cookie),
    });
    expect(forged.statusCode, forged.body).toBe(403);
    expect(forged.json()).toMatchObject({ code: "hardware_key_invalid" });

    // A genuine assertion succeeds once (here: past the gate, then 404 on
    // the missing version); replaying the same challenge is rejected.
    const genuine = await makeAssertion(reviewer.cookie, key);
    const first = await app.inject({
      method: "POST",
      url: `/dev/v1/review/decisions/${missingVersionId}`,
      payload: { decision: "approve", publicMessage: "First use", assertion: genuine },
      headers: H(reviewer.cookie),
    });
    expect(first.statusCode, first.body).toBe(404);
    expect(first.json()).toMatchObject({ code: "not_found" });

    const replay = await app.inject({
      method: "POST",
      url: `/dev/v1/review/decisions/${missingVersionId}`,
      payload: { decision: "approve", publicMessage: "First use", assertion: genuine },
      headers: H(reviewer.cookie),
    });
    expect(replay.statusCode, replay.body).toBe(403);
    expect(replay.json()).toMatchObject({ code: "hardware_key_invalid" });
  }, T);
});
