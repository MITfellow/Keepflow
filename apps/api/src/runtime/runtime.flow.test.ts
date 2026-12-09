import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { eq, inArray, like } from "drizzle-orm";
import { buildApp, configFromEnv } from "../index.js";
import { closeDb, getDb } from "../db/client.js";
import { runSeed } from "../db/seed.js";
import { approvals, auditEvents, agents, agentFiles, agentVersions, creditHolds, grants, installations, notifications, runs, runEvents, sessions, toolConnections, users, workspaces, workspaceMembers } from "../db/schema.js";
import { createRun, executeRun } from "./service.js";
import { importArchive } from "../catalog/service.js";
import { transitionVersion } from "../catalog/service.js";
import { installAgent } from "../installations/service.js";
import { buildManifest, AGENT_SEEDS, PUBLISHER_SEEDS } from "../db/seed.js";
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
        await db.delete(creditHolds).where(inArray(creditHolds.workspaceId, wsIds));
        await db.delete(grants).where(inArray(grants.workspaceId, wsIds));
        await db.delete(installations).where(inArray(installations.workspaceId, wsIds));
        await db.delete(toolConnections).where(inArray(toolConnections.workspaceId, wsIds));
        await db.delete(auditEvents).where(inArray(auditEvents.workspaceId, wsIds));
        await db.delete(workspaceMembers).where(inArray(workspaceMembers.workspaceId, wsIds));
        await db.delete(workspaces).where(inArray(workspaces.id, wsIds));
      }
      // Remove this suite's code-agent fixtures even if a test failed
      // midway (leaked published agents would pollute search gates).
      const stray = await db
        .select({ id: agents.id })
        .from(agents)
        .where(like(agents.slug, "code-agent-%"));
      if (stray.length) {
        const strayIds = stray.map((a) => a.id);
        await db.update(runs).set({ agentId: null }).where(inArray(runs.agentId, strayIds));
        const strayVersions = await db
          .select({ id: agentVersions.id })
          .from(agentVersions)
          .where(inArray(agentVersions.agentId, strayIds));
        if (strayVersions.length) {
          await db.delete(agentFiles).where(inArray(agentFiles.agentVersionId, strayVersions.map((v) => v.id)));
        }
        await db.delete(grants).where(like(grants.agentSlug, "code-agent-%"));
        await db.delete(installations).where(inArray(installations.agentId, strayIds));
        await db.delete(agentVersions).where(inArray(agentVersions.agentId, strayIds));
        await db.delete(agents).where(inArray(agents.id, strayIds));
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

  it("code-kind agent executes in the WSL2 sandbox end-to-end", async () => {
    const db = getDb(url);
    if (!db) throw new Error("db missing");
    const seed = AGENT_SEEDS[0];
    const pub = PUBLISHER_SEEDS.find((p) => p.slug === (seed?.publisherSlug ?? ""));
    if (!seed || !pub) throw new Error("seed missing");
    const slug = `code-agent-${stamp}`;
    const m = buildManifest(seed, "publisher-uuid-1", pub);
    m.slug = slug;
    m.id = slug;
    m.avatarSeed = slug;
    m.runtimeKind = "code";
    // Distinct identity so this briefly-published fixture never collides
    // with the Harbor seed in concurrent search-gate tests.
    m.name = `Code Fixture ${stamp}`;
    m.tagline = "Isolated sandbox execution fixture used by runtime tests";
    m.description = "Sandbox fixture description for runtime tests";
    m.categories = ["sandbox-fixture"];
    const bytes = zipSync({
      "agent.json": strToU8(JSON.stringify(m)),
      "entrypoint/main.js": strToU8(
        `const fs=require("fs");const i=JSON.parse(fs.readFileSync("input.json","utf8"));console.log(JSON.stringify({type:"final",text:"sandbox-done:"+i.task}))`,
      ),
    });
    const imported = await importArchive(db, bytes, { actor: "runtime-test" });
    expect(imported.status).toBe("imported");
    await transitionVersion(db, slug, "1.0.0", "published", "runtime-test");

    // Uninstalled code agent must refuse to execute.
    const refused = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs`,
      payload: { agentSlug: slug, task: "hello sandbox" },
      headers: { cookie },
    });
    expect((refused.json() as { status: string }).status).toBe("failed");

    await installAgent(db, { workspaceId, actor: "runtime-test", agentSlug: slug });

    // Kill switch blocks code execution even when installed.
    await app.inject({
      method: "PATCH",
      url: `/v1/workspaces/${workspaceId}/kill-switch`,
      payload: { enabled: true },
      headers: { cookie },
    });
    const killed = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs`,
      payload: { agentSlug: slug, task: "hello sandbox" },
      headers: { cookie },
    });
    const killedBody = killed.json() as { id: string; status: string };
    expect(killedBody.status).toBe("failed");
    const killedEvents = await app.inject({ method: "GET", url: `/v1/runs/${killedBody.id}/events`, headers: { cookie } });
    const killedItems = (killedEvents.json() as { items: Array<{ type: string; code?: string }> }).items;
    expect(killedItems.some((e) => e.type === "run.failed" && e.code === "kill_switch_active")).toBe(true);
    await app.inject({
      method: "PATCH",
      url: `/v1/workspaces/${workspaceId}/kill-switch`,
      payload: { enabled: false },
      headers: { cookie },
    });

    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/runs`,
      payload: { agentSlug: slug, task: "hello sandbox" },
      headers: { cookie },
    });
    expect(res.statusCode).toBe(201);
    // Code runs are kernel-gated: the run pauses for approval first
    // (deny-by-default grants / approval mode), then executes in the
    // sandbox only after an approved resume.
    const gated = res.json() as { id: string; status: string };
    expect(gated.status).toBe("waiting_approval");
    const pending = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/approvals?state=pending`,
      headers: { cookie },
    });
    const approval = (pending.json() as { items: Array<{ id: string; runId: string }> }).items.find(
      (a) => a.runId === gated.id,
    );
    expect(approval).toBeTruthy();
    await app.inject({
      method: "POST",
      url: `/v1/approvals/${approval?.id}/decide`,
      payload: { decision: "approved" },
      headers: { cookie },
    });
    const resumed = await app.inject({
      method: "POST",
      url: `/v1/runs/${gated.id}/resume`,
      headers: { cookie },
    });
    const body = resumed.json() as { status: string; output?: { text?: string; providerKind?: string } };
    expect(body.status).toBe("completed");
    expect(body.output?.text).toContain("sandbox-done:hello sandbox");
    expect(body.output?.providerKind).toBe("wsl2-sandbox");

    // Trial of a code agent is dry-run only: never enters the sandbox.
    const trial = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/agents/${slug}/trials`,
      payload: { task: "try it" },
      headers: { cookie },
    });
    expect(trial.statusCode).toBe(200);
    expect((trial.json() as { status: string }).status).toBe("completed");

    // Cleanup the unique code agent files (versions/agent deleted in afterAll order below via runs cleanup first).
    const agentRows = await db.select({ id: agents.id }).from(agents).where(eq(agents.slug, slug));
    const agent = agentRows[0];
    if (agent) {
      const vs = await db.select({ id: agentVersions.id }).from(agentVersions).where(eq(agentVersions.agentId, agent.id));
      for (const v of vs) {
        await db.delete(agentFiles).where(eq(agentFiles.agentVersionId, v.id));
      }
      await db
        .update(runs)
        .set({ agentId: null })
        .where(eq(runs.agentId, agent.id));
      // Installations (and their grants) reference versions — remove first.
      await db.delete(grants).where(eq(grants.agentSlug, slug));
      await db.delete(installations).where(eq(installations.agentId, agent.id));
      await db.delete(agentVersions).where(eq(agentVersions.agentId, agent.id));
      await db.delete(agents).where(eq(agents.id, agent.id));
    }
  }, 60_000);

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
