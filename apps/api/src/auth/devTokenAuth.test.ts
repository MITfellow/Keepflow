import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { inArray } from "drizzle-orm";
import { closeDb, getDb } from "../db/client.js";
import {
  apiTokens,
  auditEvents,
  organizationMembers,
  organizations,
  users,
} from "../db/schema.js";
import { hashPassword, type AuthUser } from "../auth.js";
import { mintToken } from "../orgs/tokens.js";
import {
  devTokenPreHandler,
  extractBearerToken,
  requiredScopesFor,
} from "./devTokenAuth.js";

/**
 * D7 dev-token auth: pure extraction/scope-table cases (always run)
 * plus DB-gated preHandler cases against a dummy protected route
 * (skipped when DATABASE_URL is unset, mirroring tokens.flow.test.ts).
 * Tokens are minted through the real tokens service.
 */

describe("extractBearerToken", () => {
  const req = (authorization?: string) => ({
    headers: { authorization },
  });

  it("extracts a standard Bearer credential", () => {
    expect(extractBearerToken(req("Bearer ask_live_abc123"))).toBe("ask_live_abc123");
  });

  it("is case-insensitive on the scheme and tolerant of spacing", () => {
    expect(extractBearerToken(req("bearer ask_live_abc123"))).toBe("ask_live_abc123");
    expect(extractBearerToken(req("BEARER   ask_live_abc123"))).toBe("ask_live_abc123");
    expect(extractBearerToken(req("  Bearer ask_live_abc123  "))).toBe("ask_live_abc123");
  });

  it("returns null for missing, non-Bearer, or malformed headers", () => {
    expect(extractBearerToken(req(undefined))).toBeNull();
    expect(extractBearerToken(req(""))).toBeNull();
    expect(extractBearerToken(req("Basic abc123"))).toBeNull();
    expect(extractBearerToken(req("Bearer"))).toBeNull();
    expect(extractBearerToken(req("Bearer "))).toBeNull();
    expect(extractBearerToken(req("Bearer two tokens"))).toBeNull();
  });
});

describe("requiredScopesFor", () => {
  const org = "org-1";

  it("agents: GET read, writes agents:write", () => {
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/agents`)).toEqual(["agents:read"]);
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/agents/my-agent`)).toEqual(["agents:read"]);
    expect(requiredScopesFor("POST", `/dev/v1/organizations/${org}/agents`)).toEqual(["agents:write"]);
    expect(requiredScopesFor("PUT", `/dev/v1/organizations/${org}/agents/my-agent/versions/1.0.0`)).toEqual([
      "agents:write",
    ]);
    expect(requiredScopesFor("DELETE", `/dev/v1/organizations/${org}/agents/my-agent`)).toEqual(["agents:write"]);
  });

  it("uploads/releases submit requires releases:submit only (agents:write does not satisfy)", () => {
    expect(requiredScopesFor("POST", `/dev/v1/organizations/${org}/uploads/up-1/complete`)).toEqual([
      "releases:submit",
    ]);
    expect(requiredScopesFor("POST", `/dev/v1/organizations/${org}/releases`)).toEqual(["releases:submit"]);
    expect(requiredScopesFor("POST", `/dev/v1/organizations/${org}/releases/rel-1/submit`)).toEqual([
      "releases:submit",
    ]);
    expect(requiredScopesFor("POST", `/dev/v1/organizations/${org}/agents/my-agent/package`)).toEqual([
      "releases:submit",
    ]);
    // Transport + reads stay on the agents scopes.
    expect(requiredScopesFor("POST", `/dev/v1/organizations/${org}/uploads`)).toEqual(["agents:write"]);
    expect(requiredScopesFor("PUT", `/dev/v1/organizations/${org}/uploads/up-1/parts/1`)).toEqual(["agents:write"]);
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/uploads/up-1`)).toEqual(["agents:read"]);
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/releases`)).toEqual(["agents:read"]);
  });

  it("evals: POST runs runs:execute, suites agents:read/write", () => {
    expect(requiredScopesFor("POST", `/dev/v1/organizations/${org}/agents/my-agent/eval-runs`)).toEqual([
      "runs:execute",
    ]);
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/agents/my-agent/eval-runs`)).toEqual([
      "agents:read",
    ]);
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/eval-suites`)).toEqual(["agents:read"]);
    expect(requiredScopesFor("POST", `/dev/v1/organizations/${org}/eval-suites`)).toEqual(["agents:write"]);
    expect(requiredScopesFor("PATCH", `/dev/v1/organizations/${org}/eval-suites/suite-1`)).toEqual(["agents:write"]);
  });

  it("pricing writes agents:write; analytics reads analytics:read", () => {
    expect(requiredScopesFor("POST", `/dev/v1/organizations/${org}/agents/my-agent/pricing`)).toEqual([
      "agents:write",
    ]);
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/analytics`)).toEqual(["analytics:read"]);
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/analytics/rollup`)).toEqual(["analytics:read"]);
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/agents/my-agent/analytics`)).toEqual([
      "analytics:read",
    ]);
  });

  it("session-only surfaces return null (tokens, signing keys, trusted publishers, review)", () => {
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/tokens`)).toBeNull();
    expect(requiredScopesFor("POST", `/dev/v1/organizations/${org}/tokens`)).toBeNull();
    expect(requiredScopesFor("DELETE", `/dev/v1/organizations/${org}/tokens/tok-1`)).toBeNull();
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/signing-keys`)).toBeNull();
    expect(requiredScopesFor("POST", `/dev/v1/organizations/${org}/signing-keys`)).toBeNull();
    expect(requiredScopesFor("POST", `/dev/v1/organizations/${org}/ci-trusted-publishers`)).toBeNull();
    expect(requiredScopesFor("GET", `/dev/v1/review/queue`)).toBeNull();
    expect(requiredScopesFor("POST", `/dev/v1/internal/review-decisions`)).toBeNull();
  });

  it("ignores the query string, treats HEAD as GET, and defaults unmatched paths to null", () => {
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/agents?cursor=abc`)).toEqual(["agents:read"]);
    expect(requiredScopesFor("HEAD", `/dev/v1/organizations/${org}/agents`)).toEqual(["agents:read"]);
    expect(requiredScopesFor("GET", `/dev/v1/organizations/${org}/members`)).toBeNull();
    expect(requiredScopesFor("GET", `/v1/catalog`)).toBeNull();
  });
});

/* --------------------------- DB-gated flow --------------------------- */

const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("devTokenPreHandler (live DB)", () => {
  const stamp = Date.now();
  let seq = 0;
  let app: FastifyInstance | undefined;
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];

  let ownerId = "";
  let ownerEmail = "";
  let orgId = "";
  let org2Id = "";
  let readPlaintext = "";
  let analyticsPlaintext = "";

  async function makeUser(tag: string): Promise<{ id: string; email: string }> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = `d7tok-${tag}-${stamp}-${(seq += 1)}@example.invalid`;
    const [user] = await db
      .insert(users)
      .values({ email, name: `D7 TokenAuth ${tag}`, passwordHash: hashPassword("correct-horse-battery") })
      .returning({ id: users.id });
    if (!user) throw new Error("user insert failed");
    userIds.push(user.id);
    emails.push(email);
    return { id: user.id, email };
  }

  beforeAll(async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const owner = await makeUser("owner");
    ownerId = owner.id;
    ownerEmail = owner.email;
    const [org] = await db
      .insert(organizations)
      .values({ slug: `d7-tokauth-${stamp}`, name: "D7 Token Auth", createdBy: owner.id })
      .returning({ id: organizations.id });
    if (!org) throw new Error("org insert failed");
    orgId = org.id;
    orgIds.push(org.id);
    const [org2] = await db
      .insert(organizations)
      .values({ slug: `d7-tokauth2-${stamp}`, name: "D7 Token Auth Two", createdBy: owner.id })
      .returning({ id: organizations.id });
    if (!org2) throw new Error("org2 insert failed");
    org2Id = org2.id;
    orgIds.push(org2.id);
    await db.insert(organizationMembers).values([
      { organizationId: orgId, userId: owner.id, role: "owner" },
      { organizationId: org2Id, userId: owner.id, role: "owner" },
    ]);

    const read = await mintToken(db, {
      orgId,
      actorId: owner.id,
      actorEmail: owner.email,
      name: "reader",
      scopes: ["agents:read"],
    });
    readPlaintext = read.plaintext;
    const analytics = await mintToken(db, {
      orgId,
      actorId: owner.id,
      actorEmail: owner.email,
      name: "analytics",
      scopes: ["analytics:read"],
    });
    analyticsPlaintext = analytics.plaintext;

    app = Fastify({ logger: false });
    const echo = async (req: { authUser?: AuthUser; devToken?: unknown }) => ({
      authUserId: req.authUser?.id ?? null,
      authUserEmail: req.authUser?.email ?? null,
      devToken: req.devToken ?? null,
    });
    app.get("/dev/v1/organizations/:orgId/agents", { preHandler: devTokenPreHandler(db) }, echo);
    // Session-untouched probe: an earlier preHandler resolves a
    // session user, then the token middleware must not overwrite it.
    const sessionUser: AuthUser = { id: owner.id, email: owner.email, name: "D7 Owner", role: "user" };
    app.get(
      "/dev/v1/organizations/:orgId/agents/:slug/session-probe",
      {
        preHandler: [
          async (req) => {
            req.authUser = sessionUser;
          },
          devTokenPreHandler(db),
        ],
      },
      echo,
    );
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
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app?.close();
    await closeDb();
  });

  it("happy path: valid token with required scope authenticates and sets devToken + synthetic authUser", async () => {
    if (!app) throw new Error("app missing");
    const res = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgId}/agents`,
      headers: { authorization: `Bearer ${readPlaintext}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      authUserId: string;
      authUserEmail: string;
      devToken: { kind: string; userId: string; organizationId: string; scopes: string[]; tokenId: string };
    };
    expect(body.authUserId).toBe(ownerId);
    expect(body.authUserEmail).toBe("");
    expect(body.devToken.kind).toBe("token");
    expect(body.devToken.userId).toBe(ownerId);
    expect(body.devToken.organizationId).toBe(orgId);
    expect(body.devToken.scopes).toEqual(["agents:read"]);
    expect(body.devToken.tokenId).toBeTruthy();
  });

  it("wrong scope -> 403 token_scope_insufficient", async () => {
    if (!app) throw new Error("app missing");
    const res = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgId}/agents`,
      headers: { authorization: `Bearer ${analyticsPlaintext}` },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "token_scope_insufficient", status: 403 });
  });

  it("org mismatch -> 404 not_found (no leak)", async () => {
    if (!app) throw new Error("app missing");
    const res = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${org2Id}/agents`,
      headers: { authorization: `Bearer ${readPlaintext}` },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: "not_found" });
  });

  it("invalid token -> 401 unauthorized", async () => {
    if (!app) throw new Error("app missing");
    const res = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgId}/agents`,
      headers: { authorization: "Bearer ask_live_does-not-exist" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: "unauthorized" });
  });

  it("lowercase bearer scheme authenticates", async () => {
    if (!app) throw new Error("app missing");
    const res = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgId}/agents`,
      headers: { authorization: `bearer ${readPlaintext}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it("no bearer -> passes through untouched (session flow unchanged; dummy handler sees no authUser)", async () => {
    if (!app) throw new Error("app missing");
    const res = await app.inject({ method: "GET", url: `/dev/v1/organizations/${orgId}/agents` });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { authUserId: string | null; devToken: unknown };
    expect(body.authUserId).toBeNull();
    expect(body.devToken).toBeNull();
  });

  it("session already resolved -> session wins even with a (wrong-scope) bearer attached", async () => {
    if (!app) throw new Error("app missing");
    const res = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgId}/agents/x/session-probe`,
      headers: { authorization: `Bearer ${analyticsPlaintext}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { authUserId: string; authUserEmail: string; devToken: unknown };
    expect(body.authUserId).toBe(ownerId);
    expect(body.authUserEmail).toBe(ownerEmail);
    expect(body.devToken).toBeNull();
  });
});
