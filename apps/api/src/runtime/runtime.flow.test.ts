import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import { runSeed } from "../db/seed.js";
import { approvals, auditEvents, grants, notifications, runs, runEvents, sessions, toolConnections, users, workspaces, workspaceMembers } from "../db/schema.js";
import { createRun, executeRun } from "./service.js";
import type { ModelProvider } from "./provider.js";

/**
 * Runtime flows against the real database (M7): reference agents 1/2/5
 * end-to-end on the deterministic provider, approval pause/resume,
 * denial, idempotent create, stop bound, and provider-failure chaos.
 * Skipped honestly when DATABASE_URL is unset.
 */
const url = process.env.DATABASE_URL;
const describeDb = url ? describe : describe.skip;

describeDb("runtime (live DB)", () => {
  const app = buildApp(configFromEnv({ DATABASE_URL: url }));
  const stamp = Date.now();
  let cookie = "";
  let workspaceId = "";
  const userIds: string[] = [];

  beforeAll(async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    await runSeed(db);
  });

  afterAll(async () => {
    const db = getDb(url);
    if (db) {
      const owned = userIds.length
        ? await db.select({ id: workspaces.id }).from(workspaces).where(inArray(workspaces.ownerId, userIds))
        : [];
      const wsIds = owned.map((w) => w.id);
      if (wsIds.length) {
        const runRows = await db.select({ id: runs.id }).from(runs).where(inArray(runs.workspaceId, wsIds));
        if (runRows.length) {
          const ids = runRows.map((r) => r.id);
          await db.delete(notifications).where(inArray(notifications.runId, ids));
          await db.delete(approvals).where(inArray(approvals.runId, ids));
          await db.delete(runEvents).where(inArray(runEvents.runId, ids));
          await db.delete(runs).where(inArray(runs.id, ids));
        }
        await db.delete(grants).where(inArray(grants.workspaceId, wsIds));
        await db.delete(toolConnections).where(inArray(toolConnections.workspaceId, wsIds));
        await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, wsIds));
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, wsIds));
        await db.delete(workspaces).where(inArray(workspaces.id, wsIds));
      }
      if (userIds.length) {
        await db.delete(sessions).where(inArray(sessions.userId, userIds));
        await db.delete(users).where(inArray(users.id, userIds));
      }
    }
    await app.close();
    await closeDb();
  });

  async function setup() {
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: { email: `run-${stamp}@example.invalid`, password: "correct-horse-battery", name: "Runner" },
    });
    expect(res.statusCode).toBe(201);
    userIds.push((res.json() as { userId: string }).userId);
    cookie = String(res.headers["set-cookie"]).split(";")[0] ?? "";
    const list = await app.inject({ method: "GET", url: "/v1/workspaces", headers: { cookie } });
    workspaceId = (list.json() as { items: Array<{ id: string }> }).items[0]?.id ?? "";
    expect(workspaceId).toBeTruthy();
  }

  async function connectAndGrant(toolSlug: string, scope: string, resourcePattern: string, risk: string) {
    const c = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/tools/${toolSlug}/connect`,
      headers: { cookie },
    });
    expect(c.statusCode).toBe(201);
    const g = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/grants`,
      payload: { scope, resourcePattern, risk },
      headers: { cookie },
    });
    expect(g.statusCode).toBe(201);
  }

  it("setup", async () => {
    await setup();
  });

  it("reference agent 1 (Harbor Calendar) runs end-to-end incl. tool step", async () => {
    await connectAndGrant("calendar", "calendar.read", "primary", "low");
    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs`,
      payload: { agentSlug: "harbor-calendar", task: "Plan my week around deadlines" },
      headers: { cookie },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { id: string; status: string; costMinor: number; output?: { providerKind?: string; toolExecuted?: boolean } };
    expect(body.status).toBe("completed");
    expect(body.costMinor).toBeGreaterThan(0);
    expect(body.output?.providerKind).toBe("deterministic-fake");
    expect(body.output?.toolExecuted).toBe(true);

    const events = await app.inject({ method: "GET", url: `/v1/runs/${body.id}/events`, headers: { cookie } });
    const types = (events.json() as { items: Array<{ type: string }> }).items.map((e) => e.type);
    expect(types).toContain("run.created");
    expect(types).toContain("tool_call.finished");
    expect(types).toContain("run.completed");

    const stream = await app.inject({ method: "GET", url: `/v1/runs/${body.id}/events/stream`, headers: { cookie } });
    expect(stream.headers["content-type"]).toContain("text/event-stream");
    expect(stream.body).toContain("run.completed");
  });

  it("reference agent 5 (Meeting Notes) completes with notes tool", async () => {
    await connectAndGrant("notes", "docs.write", "meeting notes folder", "low");
    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs`,
      payload: { agentSlug: "meeting-notes", task: "Turn today's standup into action items" },
      headers: { cookie },
    });
    expect(res.statusCode).toBe(201);
    expect((res.json() as { status: string }).status).toBe("completed");
  });

  it("reference agent 2 (Inbox Triage) pauses for approval, resumes after approve", async () => {
    await connectAndGrant("mail", "mail.read", "primary inbox", "medium");
    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs`,
      payload: { agentSlug: "inbox-triage", task: "Summarize unread mail and draft replies" },
      headers: { cookie },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { id: string; status: string };
    expect(body.status).toBe("waiting_approval");

    const list = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/approvals?state=pending`,
      headers: { cookie },
    });
    const items = (list.json() as { items: Array<{ id: string; runId: string }> }).items;
    const mine = items.find((a) => a.runId === body.id);
    expect(mine).toBeTruthy();

    const decided = await app.inject({
      method: "POST",
      url: `/v1/approvals/${mine?.id}/decide`,
      payload: { decision: "approved" },
      headers: { cookie },
    });
    expect(decided.statusCode).toBe(200);

    const resumed = await app.inject({
      method: "POST",
      url: `/v1/runs/${body.id}/resume`,
      headers: { cookie },
    });
    expect((resumed.json() as { status: string }).status).toBe("completed");

    const events = await app.inject({ method: "GET", url: `/v1/runs/${body.id}/events`, headers: { cookie } });
    const types = (events.json() as { items: Array<{ type: string }> }).items.map((e) => e.type);
    expect(types).toContain("approval.requested");
    expect(types).toContain("approval.resolved");
    expect(types).toContain("run.completed");
  });

  it("denied approval fails the run on resume (default deny)", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs`,
      payload: { agentSlug: "inbox-triage", task: "Draft replies to today's mail" },
      headers: { cookie },
    });
    const body = res.json() as { id: string; status: string };
    expect(body.status).toBe("waiting_approval");

    const list = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/approvals?state=pending`,
      headers: { cookie },
    });
    const mine = (list.json() as { items: Array<{ id: string; runId: string }> }).items.find((a) => a.runId === body.id);
    await app.inject({
      method: "POST",
      url: `/v1/approvals/${mine?.id}/decide`,
      payload: { decision: "denied" },
      headers: { cookie },
    });
    const resumed = await app.inject({ method: "POST", url: `/v1/runs/${body.id}/resume`, headers: { cookie } });
    expect((resumed.json() as { status: string }).status).toBe("failed");
  });

  it("create is idempotent by key", async () => {
    const key = `idem-${stamp}`;
    const first = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs`,
      payload: { agentSlug: "harbor-calendar", task: "Plan Friday", idempotencyKey: key },
      headers: { cookie },
    });
    const second = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs`,
      payload: { agentSlug: "harbor-calendar", task: "Plan Friday", idempotencyKey: key },
      headers: { cookie },
    });
    expect((first.json() as { id: string }).id).toBe((second.json() as { id: string }).id);
    expect(second.json()).toMatchObject({ deduped: true });
  });

  it("stop ends a queued run within the bound", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const { run } = await createRun(db, {
      workspaceId,
      agentSlug: "harbor-calendar",
      task: "Never runs",
      actor: "runtime-test",
    });
    const res = await app.inject({ method: "POST", url: `/v1/runs/${run.id}/stop`, headers: { cookie } });
    expect((res.json() as { status: string }).status).toBe("stopped");
    const latency = (res.json() as { stopLatencyMs?: number }).stopLatencyMs ?? 0;
    expect(latency).toBeLessThan(5000);
  });

  it("chaos: provider failure marks the run failed with a safe event", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const { run } = await createRun(db, {
      workspaceId,
      agentSlug: "harbor-calendar",
      task: "Boom task",
      actor: "runtime-test",
    });
    const throwing: ModelProvider = {
      kind: "deterministic-fake",
      complete: async () => {
        throw new Error("provider exploded");
      },
    };
    const finished = await executeRun(db, run.id, throwing, "runtime-test");
    expect(finished.status).toBe("failed");
    const events = await app.inject({ method: "GET", url: `/v1/runs/${run.id}/events`, headers: { cookie } });
    const items = (events.json() as { items: Array<{ type: string; code?: string }> }).items;
    expect(items.some((e) => e.type === "run.failed" && e.code === "provider_error")).toBe(true);
  });

  it("unknown agent is a safe 404; runs list is workspace-scoped", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs`,
      payload: { agentSlug: "nope-agent", task: "x" },
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);

    const list = await app.inject({
      method: "GET",
      url: `/v1/runs?workspaceId=${workspaceId}`,
      headers: { cookie },
    });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { total: number }).total).toBeGreaterThanOrEqual(3);
  });
});
