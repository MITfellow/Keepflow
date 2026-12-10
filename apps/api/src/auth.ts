import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { and, eq, gt } from "drizzle-orm";
import { getDb, type Db } from "./db/client.js";
import { sessions, users, workspaces, workspaceMembers } from "./db/schema.js";

/**
 * Auth (M1): scrypt password hashing, opaque session tokens hashed at
 * rest, httpOnly cookies. No JWTs, no secrets in code. Sessions are
 * server-side rows so revocation is immediate.
 */

export const SESSION_COOKIE = "as_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = scryptSync(password, Buffer.from(saltHex, "hex"), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Precomputed hash verified for unknown emails so login timing does
 *  not reveal whether an account exists (M13 review). */
export const DUMMY_PASSWORD_HASH = hashPassword("dummy-credential-for-timing-equalization");

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: string;
}

declare module "fastify" {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}

export async function createSession(
  db: Db,
  userId: string,
  reply: FastifyReply,
): Promise<void> {
  const token = randomBytes(32).toString("hex");
  await db.insert(sessions).values({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + SESSION_TTL_MS),
  });
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    // Secure in production (https); local http dev stays usable.
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

export async function destroySession(db: Db, req: FastifyRequest): Promise<void> {
  const token = (req.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
  if (token) {
    await db.delete(sessions).where(eq(sessions.tokenHash, hashToken(token)));
  }
}

/** preHandler: resolves the session cookie to a user, else 401. */
export function requireAuth(databaseUrl: string | undefined) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    // D7: requests already authenticated by devTokenPreHandler (Bearer API
    // token) skip session resolution — the preHandler set req.devToken and
    // the synthetic req.authUser.
    if ((req as unknown as { devToken?: { tokenId: string } }).devToken) return;
    const db = databaseUrl ? getDb(databaseUrl) : null;
    if (!db) {
      return reply.status(503).send({
        error: { code: "not_configured", message: "Database is not configured." },
      });
    }
    const token = (req.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    if (!token) {
      return reply.status(401).send({
        error: { code: "unauthorized", message: "Sign in required." },
      });
    }
    const rows = await db
      .select({ user: users, session: sessions })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(eq(sessions.tokenHash, hashToken(token)));
    const row = rows[0];
    if (!row || row.session.expiresAt.getTime() < Date.now()) {
      return reply.status(401).send({
        error: { code: "unauthorized", message: "Session expired. Sign in again." },
      });
    }
    req.authUser = {
      id: row.user.id,
      email: row.user.email,
      name: row.user.name,
      role: row.user.role,
    };
  };
}

export async function requireMember(
  db: Db,
  workspaceId: string,
  userId: string,
  roles?: Array<"owner" | "admin" | "member">,
): Promise<"owner" | "admin" | "member" | null> {
  const rows = await db
    .select()
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, workspaceId));
  const member = rows.find((m) => m.userId === userId);
  if (!member) return null;
  if (roles && !roles.includes(member.role)) return null;
  return member.role;
}

export async function workspaceExists(db: Db, workspaceId: string): Promise<boolean> {
  const rows = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId));
  return rows.length > 0;
}

export async function userByEmail(db: Db, email: string) {
  const rows = await db.select().from(users).where(eq(users.email, email.toLowerCase()));
  return rows[0] ?? null;
}

export async function liveSessionCount(db: Db, userId: string): Promise<number> {
  const rows = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date())));
  return rows.length;
}
