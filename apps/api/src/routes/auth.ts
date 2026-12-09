import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getDb } from "../db/client.js";
import { subscriptions, users, workspaces, workspaceMembers } from "../db/schema.js";
import { createSession, destroySession, DUMMY_PASSWORD_HASH, hashPassword, requireAuth, userByEmail, verifyPassword } from "../auth.js";
import { recordAudit } from "../audit.js";
import { errorResponses, jsonSchema } from "../openapi.js";
import { desc, eq } from "drizzle-orm";

/**
 * Auth routes (M1): signup (user + personal workspace), login, logout,
 * session probe, /v1/me. Generic credential errors (no enumeration).
 */

const SignupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(12).max(200),
  name: z.string().min(1).max(120),
});
const LoginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1).max(200),
});

/** OpenAPI response shapes, matching the handlers below exactly. */
const AuthSuccessSchema = {
  type: "object",
  required: ["userId", "status"],
  properties: {
    userId: { type: "string" },
    status: { type: "string", enum: ["authenticated"] },
  },
} as const;

const invalid = (reply: import("fastify").FastifyReply, message: string) =>
  reply.status(400).send({ error: { code: "validation_error", message } });

export function registerAuthRoutes(app: FastifyInstance, databaseUrl: string | undefined): void {
  const auth = requireAuth(databaseUrl);

  app.post(
    "/v1/auth/signup",
    {
      schema: {
        body: jsonSchema(SignupSchema),
        response: { 201: AuthSuccessSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
    const parsed = SignupSchema.safeParse(req.body);
    if (!parsed.success) return invalid(reply, "Check the email, name, and password (12+ characters).");
    const db = getDb(databaseUrl);
    if (!db) return reply.status(503).send({ error: { code: "not_configured", message: "Database is not configured." } });
    const { email, password, name } = parsed.data;
    const existing = await userByEmail(db, email);
    if (existing) {
      return reply.status(409).send({ error: { code: "conflict", message: "An account with this email already exists. Sign in instead." } });
    }
    const [user] = await db
      .insert(users)
      .values({ email: email.toLowerCase(), name, passwordHash: hashPassword(password) })
      .returning({ id: users.id });
    if (!user) return reply.status(500).send({ error: { code: "server_error", message: "Could not create the account." } });
    const [ws] = await db
      .insert(workspaces)
      .values({ name: `${name}'s workspace`, ownerId: user.id })
      .returning({ id: workspaces.id });
    if (ws) {
      await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: user.id, role: "owner" });
      await recordAudit(db, {
        workspaceId: ws.id,
        actor: email.toLowerCase(),
        action: "workspace.created",
        target: "workspace",
        inputSummary: { via: "signup" },
        result: "ok",
      });
    }
    await createSession(db, user.id, reply);
    return reply.status(201).send({ userId: user.id, status: "authenticated" });
  });

  app.post(
    "/v1/auth/login",
    {
      schema: {
        body: jsonSchema(LoginSchema),
        response: { 200: AuthSuccessSchema, ...errorResponses },
      },
    },
    async (req, reply) => {
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) return invalid(reply, "Email and password are required.");
    const db = getDb(databaseUrl);
    if (!db) return reply.status(503).send({ error: { code: "not_configured", message: "Database is not configured." } });
    const user = await userByEmail(db, parsed.data.email);
    // Always run scrypt (dummy hash for unknown emails) so timing does
    // not reveal account existence; failure stays generic either way.
    const passwordOk = verifyPassword(parsed.data.password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
    if (!user || !passwordOk) {
      return reply.status(401).send({ error: { code: "invalid_credentials", message: "Email or password is incorrect." } });
    }
    await createSession(db, user.id, reply);
    return reply.send({ userId: user.id, status: "authenticated" });
  });

  app.post(
    "/v1/auth/logout",
    {
      preHandler: auth,
      schema: {
        response: {
          200: {
            type: "object",
            required: ["signedOut"],
            properties: { signedOut: { type: "boolean" } },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
    const db = getDb(databaseUrl);
    if (db) await destroySession(db, req);
    reply.clearCookie("as_session", { path: "/" });
    return reply.send({ signedOut: true });
  });

  app.get(
    "/v1/auth/session",
    {
      preHandler: auth,
      schema: {
        response: {
          200: {
            type: "object",
            properties: {
              userId: { type: "string" },
              email: { type: "string" },
              name: { type: "string" },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
    return reply.send({
      userId: req.authUser?.id,
      email: req.authUser?.email,
      name: req.authUser?.name,
    });
  });

  app.get(
    "/v1/me",
    {
      preHandler: auth,
      schema: {
        response: {
          200: {
            type: "object",
            required: ["userId", "name", "email", "plan", "creditsMinor", "countryRegion"],
            properties: {
              userId: { type: "string" },
              name: { type: "string" },
              email: { type: "string" },
              plan: { type: "string" },
              creditsMinor: { type: "integer" },
              countryRegion: { type: "string" },
            },
          },
          ...errorResponses,
        },
      },
    },
    async (req, reply) => {
    const db = getDb(databaseUrl);
    if (!db || !req.authUser) {
      return reply.status(503).send({ error: { code: "not_configured", message: "Database is not configured." } });
    }
    const memberships = await db
      .select({ workspace: workspaces })
      .from(workspaceMembers)
      .innerJoin(workspaces, eq(workspaceMembers.workspaceId, workspaces.id))
      .where(eq(workspaceMembers.userId, req.authUser.id))
      .orderBy(desc(workspaces.createdAt))
      .limit(1);
    const ws = memberships[0]?.workspace;
    let plan: string = "free";
    if (ws) {
      const subs = await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.workspaceId, ws.id))
        .orderBy(desc(subscriptions.createdAt))
        .limit(1);
      if (subs[0]?.state === "active") plan = subs[0].planId;
    }
    return reply.send({
      userId: req.authUser.id,
      name: req.authUser.name,
      email: req.authUser.email,
      plan,
      creditsMinor: 0,
      countryRegion: ws?.countryRegion ?? "IN",
    });
  });
}
