import { afterAll, describe, expect, it } from "vitest";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import {
  agents,
  auditEvents,
  notifications,
  reviewerAccess,
  reviewerCredentials,
  sessions,
  users,
  workspaceMembers,
  workspaces,
} from "../db/schema.js";
import { hashPassword, hashToken } from "../auth.js";

/**
 * Reports deadline + hardware step-up flows (D13 follow-ups, migration
 * 0032) against the real database: submit stamps due_at ≈ +7d and the
 * reporter's newest workspace; forcing due_at into the past surfaces
 * overdue=true in the reviewer queue; PATCH without an assertion is
 * 403 hardware_key_invalid and a non-reviewer PATCH is 403
 * reviewer_not_enrolled; a valid WebAuthn assertion resolves the
 * report, writes exactly one completion receipt notification for the
 * reporter workspace, and a repeat PATCH stays idempotent (no second
 * notification). Skipped when DATABASE_URL is unset. Requires
 * migrations through 0032. Routes come from buildApp (index.ts wires
 * both devReview and devEngagement centrally).
 *
 * The CBOR encoder / assertion builders below are the minimal copies
 * from catalog/devReview.flow.test.ts (test-only; the server-side
 * decoder is catalog/reviewGate.ts).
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
  if (value instanceof Map) {
    const parts = [cborHead(5, value.size)];
    for (const [k, v] of value) parts.push(cborEncode(k), cborEncode(v));
    return Buffer.concat(parts);
  }
  throw new Error("unsupported cbor test value");
}

/* ------------------------------ test key ------------------------------ */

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

describeDb("reports deadline + assertion (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let seq = 0;
  const userIds: string[] = [];
  const emails: string[] = [];
  const workspaceIds: string[] = [];
  const agentSlug = `d13r-agent-${stamp}`;
  const T = 60_000;
  const H = (cookie: string) => ({ cookie });

  interface TestUser { id: string; email: string; cookie: string }
  let reporter: TestUser;
  let reviewer: TestUser;
  let outsider: TestUser;
  let agentId = "";
  let reporterWorkspaceId = "";
  let reportId = "";
  const key = makeKey();

  async function makeUser(tag: string): Promise<TestUser> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    seq += 1;
    const email = `d13r-${tag}-${stamp}-${seq}@example.invalid`;
    const [user] = await db
      .insert(users)
      .values({ email, name: `D13R ${tag} ${seq}`, passwordHash: hashPassword("correct-horse-battery") })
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

  async function makeAssertion(cookie: string): Promise<Record<string, string>> {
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

  async function patchReport(
    cookie: string,
    payload: Record<string, unknown>,
  ) {
    return app.inject({
      method: "PATCH",
      url: `/dev/v1/review/reports/${reportId}`,
      payload,
      headers: H(cookie),
    });
  }

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (workspaceIds.length) {
        await db.delete(notifications).where(inArray(notifications.workspaceId, workspaceIds)).catch(() => {});
      }
      if (agentId) {
        await db.execute(sql`DELETE FROM reports WHERE agent_id = ${agentId}`).catch(() => {});
        await db.delete(agents).where(eq(agents.id, agentId)).catch(() => {});
      }
      if (userIds.length) {
        await db.delete(reviewerCredentials).where(inArray(reviewerCredentials.userId, userIds)).catch(() => {});
        await db.delete(reviewerAccess).where(inArray(reviewerAccess.userId, userIds)).catch(() => {});
      }
      const actors = [...userIds, ...emails];
      if (actors.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.actor, actors)).catch(() => {});
      }
      if (workspaceIds.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, workspaceIds)).catch(() => {});
      }
      if (userIds.length) {
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.userId, userIds)).catch(() => {});
      }
      if (workspaceIds.length) {
        await db.delete(workspaces).where(inArray(workspaces.id, workspaceIds)).catch(() => {});
      }
      if (userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, userIds)).catch(() => {});
        await db.delete(users).where(inArray(users.id, userIds)).catch(() => {});
      }
    }
    await app.close();
    await closeDb();
  });

  it("setup: reporter + workspace, enrolled reviewer with hardware credential, agent", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    reporter = await makeUser("reporter");
    reviewer = await makeUser("reviewer");
    outsider = await makeUser("outsider");

    const [ws] = await db
      .insert(workspaces)
      .values({ name: `D13R Workspace ${stamp}`, ownerId: reporter.id })
      .returning({ id: workspaces.id });
    if (!ws) throw new Error("workspace insert failed");
    reporterWorkspaceId = ws.id;
    workspaceIds.push(ws.id);
    await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: reporter.id, role: "owner" });

    await db.insert(reviewerAccess).values({ userId: reviewer.id, tier: "standard", enabled: true });

    const [agent] = await db
      .insert(agents)
      .values({ slug: agentSlug, ownerId: reporter.id })
      .returning({ id: agents.id });
    if (!agent) throw new Error("agent insert failed");
    agentId = agent.id;

    const registered = await app.inject({
      method: "POST",
      url: "/dev/v1/review/credentials",
      payload: { attestationObjectB64u: buildAttestation(key), label: "d13r test key" },
      headers: H(reviewer.cookie),
    });
    expect(registered.statusCode, registered.body).toBe(201);
    expect(registered.json()).toMatchObject({ credentialId: key.credentialId });
  }, T);

  it("submit stamps due_at ≈ +7d and reporterWorkspaceId (view + DB row)", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const before = Date.now();
    const created = await app.inject({
      method: "POST",
      url: `/v1/agents/${agentSlug}/reports`,
      payload: { reason: "Deadline tracking probe", details: "Checking due_at stamping." },
      headers: H(reporter.cookie),
    });
    expect(created.statusCode, created.body).toBe(201);
    const report = created.json() as {
      id: string;
      status: string;
      dueAt: string | null;
      overdue: boolean;
      reporterWorkspaceId: string | null;
    };
    reportId = report.id;
    expect(report.status).toBe("open");
    expect(report.reporterWorkspaceId).toBe(reporterWorkspaceId);
    expect(report.overdue).toBe(false);
    expect(report.dueAt).toBeTruthy();
    const dueMs = Date.parse(report.dueAt as string);
    const expected = before + 7 * 24 * 60 * 60 * 1000;
    expect(Math.abs(dueMs - expected)).toBeLessThan(120_000);

    const res = await db.execute(
      sql`SELECT due_at, reporter_workspace_id FROM reports WHERE id = ${reportId}`,
    );
    const rows = res.rows as Array<{ due_at: Date | string; reporter_workspace_id: string }>;
    expect(rows[0]).toBeTruthy();
    expect(rows[0]?.reporter_workspace_id).toBe(reporterWorkspaceId);
    expect(Math.abs(new Date(rows[0]?.due_at as Date).getTime() - expected)).toBeLessThan(120_000);
  }, T);

  it("forced-past due_at surfaces overdue=true in the reviewer queue (read needs no assertion)", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await db.execute(
      sql`UPDATE reports SET due_at = now() - interval '1 day' WHERE id = ${reportId}`,
    );
    const listed = await app.inject({
      method: "GET",
      url: "/dev/v1/review/reports?status=open",
      headers: H(reviewer.cookie),
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const items = (listed.json() as {
      items: Array<{ id: string; dueAt: string | null; overdue: boolean }>;
    }).items;
    const found = items.find((i) => i.id === reportId);
    expect(found).toBeTruthy();
    expect(found?.overdue).toBe(true);
    expect(found?.dueAt).toBeTruthy();
    expect(Date.parse(found?.dueAt as string)).toBeLessThan(Date.now());
  }, T);

  it("PATCH without assertion → 403 hardware_key_invalid; non-reviewer → 403 reviewer_not_enrolled", async () => {
    const noAssertion = await patchReport(reviewer.cookie, { status: "resolved" });
    expect(noAssertion.statusCode, noAssertion.body).toBe(403);
    expect((noAssertion.json() as { code?: string }).code).toBe("hardware_key_invalid");

    const nonReviewer = await patchReport(outsider.cookie, { status: "resolved" });
    expect(nonReviewer.statusCode, nonReviewer.body).toBe(403);
    expect((nonReviewer.json() as { code?: string }).code).toBe("reviewer_not_enrolled");
  }, T);

  it("PATCH with valid assertion resolves + one receipt; repeat PATCH stays single-receipt", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    const assertion = await makeAssertion(reviewer.cookie);
    const resolved = await patchReport(reviewer.cookie, { status: "resolved", assertion });
    expect(resolved.statusCode, resolved.body).toBe(200);
    const body = resolved.json() as { status: string; dueAt: string | null; overdue: boolean };
    expect(body.status).toBe("resolved");
    expect(body.dueAt).toBeTruthy();
    expect(body.overdue).toBe(false);

    const receipts = await db
      .select()
      .from(notifications)
      .where(eq(notifications.workspaceId, reporterWorkspaceId));
    const mine = receipts.filter(
      (n) => n.userId === reporter.id && n.title === "Your report was resolved.",
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]?.body).toBe("Your report was resolved.");

    const auditRows = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "report.resolved"));
    const mine2 = auditRows.filter((a) => {
      const summary = a.inputSummary as Record<string, unknown> | null;
      return summary?.["reportId"] === reportId;
    });
    expect(mine2.length).toBeGreaterThanOrEqual(1);
    const summary = mine2[0]?.inputSummary as Record<string, unknown>;
    expect(summary["dueAt"]).toBeTruthy();
    // due_at was forced into the past above, so the deadline was missed.
    expect(summary["metDeadline"]).toBe(false);

    const assertion2 = await makeAssertion(reviewer.cookie);
    const again = await patchReport(reviewer.cookie, { status: "resolved", assertion: assertion2 });
    expect(again.statusCode, again.body).toBe(200);
    expect((again.json() as { status: string }).status).toBe("resolved");

    const after = await db
      .select()
      .from(notifications)
      .where(eq(notifications.workspaceId, reporterWorkspaceId));
    const mineAfter = after.filter(
      (n) => n.userId === reporter.id && n.title === "Your report was resolved.",
    );
    expect(mineAfter).toHaveLength(1);
  }, T);
});
