import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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
import { verifyToken } from "../orgs/tokens.js";
import { registerDevOidcExchangeRoutes } from "../routes/devOidcExchange.js";
import {
  clearCiDiscoveryCache,
  createTrustedPublisher,
  orgCiTrustedPublishers,
} from "./oidcExchange.js";
import type { OidcConfig } from "./oidc.js";

/**
 * D7 OIDC trusted publishing (live DB + local HTTP JWKS server).
 * A real RSA keypair is generated in-test; discovery + JWKS are
 * served from a node:http server on an ephemeral loopback port, and
 * RS256 JWTs are signed by a test helper. Skipped when
 * DATABASE_URL is unset (mirrors the other *.flow.test.ts suites).
 * Requires migration 0027 (org_ci_trusted_publishers).
 */

const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const KID = "d7-test-key-1";
const AUDIENCE = "agentstore-ci-test";
const REPO = "acme/widgets";
const REF = "refs/heads/main";
const WORKFLOW_FILE = "publish.yml";
const WORKFLOW_REF = `${REPO}/.github/workflows/${WORKFLOW_FILE}@${REF}`;

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const exportedJwk = publicKey.export({ format: "jwk" }) as unknown as Record<string, unknown>;
const PUBLIC_JWK: Record<string, unknown> = { ...exportedJwk, kid: KID, alg: "RS256", use: "sig" };

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function ciClaims(issuer: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    iss: issuer,
    aud: AUDIENCE,
    sub: `repo:${REPO}:ref:${REF}`,
    repository: REPO,
    ref: REF,
    workflow_ref: WORKFLOW_REF,
    job_workflow_ref: WORKFLOW_REF,
    workflow: WORKFLOW_FILE,
    sha: "0123456789abcdef0123456789abcdef01234567",
    iat: nowSec - 10,
    exp: nowSec + 600,
    ...overrides,
  };
}

function signCiToken(claims: Record<string, unknown>): string {
  const header = { alg: "RS256", typ: "JWT", kid: KID };
  const signingInput = `${b64urlJson(header)}.${b64urlJson(claims)}`;
  const signature = cryptoSign("RSA-SHA256", Buffer.from(signingInput, "utf8"), privateKey);
  return `${signingInput}.${signature.toString("base64url")}`;
}

interface FixtureUser {
  id: string;
  email: string;
  cookie: string;
}

describeDb("D7 OIDC trusted publishing (live DB + local JWKS)", () => {
  const stamp = Date.now();
  let seq = 0;
  let app: FastifyInstance | undefined;
  let unconfiguredApp: FastifyInstance | undefined;
  let idp: Server | undefined;
  let issuer = "";
  const userIds: string[] = [];
  const emails: string[] = [];
  const orgIds: string[] = [];

  let owner: FixtureUser;
  let outsider: FixtureUser;
  let orgId = "";
  let org2Id = "";
  let publisherId = "";

  async function makeUser(tag: string): Promise<FixtureUser> {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const email = `d7oidc-${tag}-${stamp}-${(seq += 1)}@example.invalid`;
    const [user] = await db
      .insert(users)
      .values({ email, name: `D7 OIDC ${tag}`, passwordHash: hashPassword("correct-horse-battery") })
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

  beforeAll(async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");

    // Local test IdP: discovery + JWKS on an ephemeral loopback port.
    idp = createServer((req, res) => {
      const send = (value: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.url === "/.well-known/openid-configuration") {
        send({
          issuer,
          jwks_uri: `${issuer}/jwks`,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
        });
      } else if (req.url === "/jwks") {
        send({ keys: [PUBLIC_JWK] });
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => idp?.listen(0, "127.0.0.1", resolve));
    const address = idp.address() as AddressInfo;
    issuer = `http://127.0.0.1:${address.port}`;

    owner = await makeUser("owner");
    outsider = await makeUser("outsider");
    const [org] = await db
      .insert(organizations)
      .values({ slug: `d7-oidc-${stamp}`, name: "D7 OIDC Org", createdBy: owner.id })
      .returning({ id: organizations.id });
    if (!org) throw new Error("org insert failed");
    orgId = org.id;
    const [org2] = await db
      .insert(organizations)
      .values({ slug: `d7-oidc2-${stamp}`, name: "D7 OIDC Org Two", createdBy: owner.id })
      .returning({ id: organizations.id });
    if (!org2) throw new Error("org2 insert failed");
    org2Id = org2.id;
    orgIds.push(orgId, org2Id);
    await db.insert(organizationMembers).values([
      { organizationId: orgId, userId: owner.id, role: "owner" },
      { organizationId: org2Id, userId: owner.id, role: "owner" },
    ]);

    const row = await createTrustedPublisher(db, {
      orgId,
      actorId: owner.id,
      actorEmail: owner.email,
      repo: REPO,
      ref: REF,
      workflow: WORKFLOW_FILE,
    });
    publisherId = row.id;

    const oidcConfig: OidcConfig = {
      issuerUrl: issuer,
      clientId: AUDIENCE,
      clientSecret: "test-client-secret",
      redirectUri: "http://127.0.0.1:8080/dev/v1/auth/oidc/callback",
    };
    app = Fastify({ logger: false });
    await app.register(cookie);
    registerDevOidcExchangeRoutes(app, { databaseUrl: url, oidcConfig });
    await app.ready();

    unconfiguredApp = Fastify({ logger: false });
    await unconfiguredApp.register(cookie);
    registerDevOidcExchangeRoutes(unconfiguredApp, { databaseUrl: url });
    await unconfiguredApp.ready();
  });

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      if (orgIds.length) {
        await db.delete(orgCiTrustedPublishers).where(inArray(orgCiTrustedPublishers.organizationId, orgIds));
        await db.delete(apiTokens).where(inArray(apiTokens.organizationId, orgIds));
        await db.delete(organizationMembers).where(inArray(organizationMembers.organizationId, orgIds));
        await db.delete(organizations).where(inArray(organizations.id, orgIds));
      }
      if (emails.length) {
        await db.delete(auditEvents).where(inArray(auditEvents.actor, emails));
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app?.close();
    await unconfiguredApp?.close();
    if (idp) await new Promise<void>((resolve) => idp?.close(() => resolve()));
    clearCiDiscoveryCache();
    await closeDb();
  });

  it("valid exchange -> 200 releases:submit token (10 min), api_tokens row stored hashed, provenance returned", async () => {
    if (!app) throw new Error("app missing");
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const before = Date.now();

    const res = await app.inject({
      method: "POST",
      url: "/dev/v1/auth/oidc-exchange",
      payload: {
        organizationId: orgId,
        idToken: signCiToken(ciClaims(issuer)),
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      token: string;
      expiresAt: string;
      scopes: string[];
      provenance: { repo: string; ref: string; workflowRef: string; subject: string; sha: string };
    };
    expect(body.token.startsWith("ask_live_")).toBe(true);
    expect(body.scopes).toEqual(["releases:submit"]);
    const ttlMs = new Date(body.expiresAt).getTime() - before;
    expect(ttlMs).toBeGreaterThan(9 * 60 * 1000);
    expect(ttlMs).toBeLessThan(11 * 60 * 1000);
    expect(body.provenance).toMatchObject({
      repo: REPO,
      ref: REF,
      workflowRef: WORKFLOW_REF,
      subject: `repo:${REPO}:ref:${REF}`,
      sha: "0123456789abcdef0123456789abcdef01234567",
    });

    const hash = createHash("sha256").update(body.token).digest("hex");
    const [row] = await db.select().from(apiTokens).where(eq(apiTokens.tokenHash, hash));
    if (!row) throw new Error("api_tokens row missing");
    expect(row.organizationId).toBe(orgId);
    expect(row.name).toBe("ci-trusted-publishing");
    expect(row.scopes).toEqual(["releases:submit"]);
    expect(row.createdBy).toBe(owner.id); // allowlist creator attribution
    const rowTtlMs = row.expiresAt.getTime() - before;
    expect(rowTtlMs).toBeGreaterThan(9 * 60 * 1000);
    expect(rowTtlMs).toBeLessThan(11 * 60 * 1000);

    // The minted token verifies through the D7 token seam.
    expect(await verifyToken(db, body.token)).toMatchObject({
      organizationId: orgId,
      scopes: ["releases:submit"],
    });
  });

  it("wrong audience -> 401 oidc_token_invalid (generic)", async () => {
    if (!app) throw new Error("app missing");
    const res = await app.inject({
      method: "POST",
      url: "/dev/v1/auth/oidc-exchange",
      payload: {
        organizationId: orgId,
        idToken: signCiToken(ciClaims(issuer, { aud: "someone-else" })),
      },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: "oidc_token_invalid" });
  });

  it("expired token -> 401 oidc_token_invalid", async () => {
    if (!app) throw new Error("app missing");
    const nowSec = Math.floor(Date.now() / 1000);
    const res = await app.inject({
      method: "POST",
      url: "/dev/v1/auth/oidc-exchange",
      payload: {
        organizationId: orgId,
        idToken: signCiToken(ciClaims(issuer, { exp: nowSec - 60 })),
      },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: "oidc_token_invalid" });
  });

  it("repo mismatch -> 403 trusted_publisher_no_match", async () => {
    if (!app) throw new Error("app missing");
    const res = await app.inject({
      method: "POST",
      url: "/dev/v1/auth/oidc-exchange",
      payload: {
        organizationId: orgId,
        idToken: signCiToken(ciClaims(issuer, { repository: "acme/other" })),
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "trusted_publisher_no_match" });
  });

  it("workflow mismatch -> 403 trusted_publisher_no_match", async () => {
    if (!app) throw new Error("app missing");
    const res = await app.inject({
      method: "POST",
      url: "/dev/v1/auth/oidc-exchange",
      payload: {
        organizationId: orgId,
        idToken: signCiToken(
          ciClaims(issuer, {
            workflow_ref: `${REPO}/.github/workflows/other.yml@${REF}`,
            job_workflow_ref: `${REPO}/.github/workflows/other.yml@${REF}`,
            workflow: "other.yml",
          }),
        ),
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "trusted_publisher_no_match" });
  });

  it("unconfigured deployment -> 503 not_configured", async () => {
    if (!unconfiguredApp) throw new Error("unconfigured app missing");
    const res = await unconfiguredApp.inject({
      method: "POST",
      url: "/dev/v1/auth/oidc-exchange",
      payload: { organizationId: orgId, idToken: signCiToken(ciClaims(issuer)) },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: "not_configured" });
  });

  it("allowlist CRUD routes: create/list/delete, duplicate 409, cross-org delete 404, non-member 404", async () => {
    if (!app) throw new Error("app missing");
    const H = (cookieHeader: string) => ({ cookie: cookieHeader });

    // Unauthenticated create -> requireAuth 401.
    const unauth = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgId}/ci-trusted-publishers`,
      payload: { repo: "acme/api", ref: REF },
    });
    expect(unauth.statusCode).toBe(401);

    // Owner creates a second allowlist row.
    const created = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgId}/ci-trusted-publishers`,
      headers: H(owner.cookie),
      payload: { repo: "acme/api", ref: REF, workflow: "release.yml" },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json() as { id: string; repo: string; ref: string; workflow: string };
    expect(createdBody.repo).toBe("acme/api");
    expect(createdBody.workflow).toBe("release.yml");

    // Duplicate (org, repo, ref, workflow) -> 409.
    const dup = await app.inject({
      method: "POST",
      url: `/dev/v1/organizations/${orgId}/ci-trusted-publishers`,
      headers: H(owner.cookie),
      payload: { repo: "acme/api", ref: REF, workflow: "release.yml" },
    });
    expect(dup.statusCode).toBe(409);

    // List shows both rows (the beforeAll row + this one).
    const list = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgId}/ci-trusted-publishers`,
      headers: H(owner.cookie),
    });
    expect(list.statusCode).toBe(200);
    const listBody = list.json() as { items: Array<{ id: string }> };
    expect(listBody.items.map((i) => i.id)).toContain(publisherId);
    expect(listBody.items.map((i) => i.id)).toContain(createdBody.id);

    // Non-member list -> 404 (no existence leak).
    const outsiderList = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgId}/ci-trusted-publishers`,
      headers: H(outsider.cookie),
    });
    expect(outsiderList.statusCode).toBe(404);

    // Cross-org delete: org2 path with an org1 publisher id -> 404.
    const crossDelete = await app.inject({
      method: "DELETE",
      url: `/dev/v1/organizations/${org2Id}/ci-trusted-publishers/${createdBody.id}`,
      headers: H(owner.cookie),
    });
    expect(crossDelete.statusCode).toBe(404);
    expect(crossDelete.json()).toMatchObject({ code: "not_found" });

    // Own delete -> 204, then list no longer contains it.
    const del = await app.inject({
      method: "DELETE",
      url: `/dev/v1/organizations/${orgId}/ci-trusted-publishers/${createdBody.id}`,
      headers: H(owner.cookie),
    });
    expect(del.statusCode).toBe(204);
    expect(del.payload).toBe("");

    const afterList = await app.inject({
      method: "GET",
      url: `/dev/v1/organizations/${orgId}/ci-trusted-publishers`,
      headers: H(owner.cookie),
    });
    const afterBody = afterList.json() as { items: Array<{ id: string }> };
    expect(afterBody.items.map((i) => i.id)).not.toContain(createdBody.id);
  });
});
