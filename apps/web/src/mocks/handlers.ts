/**
 * MSW handlers for the mock API (brief §11). Deterministic seeded data,
 * realistic latency (80–400ms), dev-forced slow/failing/offline modes,
 * mutations persisted via state.ts. Clearly a simulator — the real
 * backend speaks the same contract (docs/openapi.yaml).
 */
import { delay, http, HttpResponse } from "msw";
import { chartRank } from "./seed";
import { getDb, getMockMode } from "./state";
import { scenarioFor, simulateRun } from "./simulator";
import type { ChartKind } from "@/lib/api/contract";

const err = (code: string, message: string, status: number) =>
  HttpResponse.json({ error: { code, message } }, { status });

async function latency(): Promise<Response | null> {
  const mode = getMockMode();
  if (mode === "offline") return HttpResponse.error();
  if (mode === "failing") {
    await delay(450);
    return err("server_error", "The mock is forced to fail (dev panel).", 500);
  }
  await delay(mode === "slow" ? 1600 : 80 + Math.random() * 320);
  return null;
}

const ok = (body: unknown, status = 200) =>
  HttpResponse.json(body as Parameters<typeof HttpResponse.json>[0], { status });

function page<T>(items: T[], url: URL) {
  const cursor = url.searchParams.get("cursor");
  const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 24)));
  const start = cursor ? Number(cursor) : 0;
  const slice = items.slice(start, start + limit);
  return ok({
    items: slice,
    nextCursor: start + limit < items.length ? String(start + limit) : null,
    hasMore: start + limit < items.length,
    total: items.length,
  });
}

import type { AgentDetail } from "@/lib/api/contract";

function agentView(a: AgentDetail) {
  if (!a) return null;
  const used = getDb().user.trialUsed[a.slug] ?? 0;
  return {
    ...a,
    trialRunsLeft:
      a.pricing.trialRunCount != null && a.pricing.trialRunCount > 0
        ? Math.max(0, a.pricing.trialRunCount - used)
        : null,
  };
}

export const handlers = [
  http.get("*/v1/me", async () => {
    const f = await latency();
    if (f) return f;
    return ok(getDb().data.me);
  }),

  http.get("*/v1/agents", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    const url = new URL(request.url);
    const db = getDb();
    let items = [...db.data.agents].filter((a) => !a.suspended);
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const cat = url.searchParams.get("category");
    const pricing = url.searchParams.get("pricingModel");
    const verified = url.searchParams.get("verified");
    const autonomy = url.searchParams.get("autonomy");
    const minRating = url.searchParams.get("minRating");
    const tier = url.searchParams.get("modelTier");
    const maxCost = url.searchParams.get("maxCostMinor");
    const maxSecs = url.searchParams.get("maxTaskSeconds");
    const integration = url.searchParams.get("integration");
    if (q) items = items.filter((a) => `${a.name} ${a.tagline} ${a.description} ${a.categories.join(" ")} ${a.publisher.name}`.toLowerCase().includes(q));
    if (cat) items = items.filter((a) => a.categories.includes(cat));
    if (pricing) items = items.filter((a) => a.pricing.model === pricing);
    if (verified === "true") items = items.filter((a) => a.publisher.verified);
    if (autonomy) items = items.filter((a) => a.autonomyLevel === Number(autonomy));
    if (minRating) items = items.filter((a) => (a.rating ?? 0) >= Number(minRating));
    if (tier) items = items.filter((a) => a.capabilityTier === tier);
    if (maxCost) items = items.filter((a) => (a.costPerTaskMinor ?? 0) <= Number(maxCost));
    if (maxSecs) items = items.filter((a) => (a.avgTaskSeconds ?? 99999) <= Number(maxSecs));
    if (integration) items = items.filter((a) => a.toolsUsed.includes(integration));
    const sort = url.searchParams.get("sort") ?? "relevance";
    if (sort === "rating") items.sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1));
    if (sort === "success_rate") items.sort((a, b) => (b.successRate ?? -1) - (a.successRate ?? -1));
    if (sort === "newest") items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (sort === "cheapest") items.sort((a, b) => (a.costPerTaskMinor ?? 99999) - (b.costPerTaskMinor ?? 99999));
    return page(items.map(agentView).filter(Boolean), url);
  }),

  http.post("*/v1/agents/:slug/reports", async () => {
    const f = await latency();
    if (f) return f;
    return ok({ reportId: `rep-${Date.now()}`, status: "open" }, 201);
  }),

  http.get("*/v1/agents/:slug/sample-run", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    const agent = db.agentBySlug(String(params.slug));
    if (!agent) return err("not_found", "Agent not found.", 404);
    const events = simulateRun({
      runId: `sample-${agent.slug}`,
      agentSlug: agent.slug,
      agentName: agent.name,
      task: agent.canDo[0] ?? "Sample task",
      scenario: "success",
    });
    return ok({ events });
  }),

  http.get("*/v1/agents/:slug", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const a = getDb().agentBySlug(String(params.slug));
    if (!a) return err("not_found", "Agent not found.", 404);
    return ok(agentView(a));
  }),

  http.get("*/v1/agents/:slug/reviews", async ({ params, request }) => {
    const f = await latency();
    if (f) return f;
    const url = new URL(request.url);
    const sort = url.searchParams.get("sort") ?? "most_helpful";
    const items = getDb().reviewsFor(String(params.slug));
    if (sort === "most_helpful") items.sort((a, b) => b.helpfulCount - a.helpfulCount);
    if (sort === "most_favorable") items.sort((a, b) => b.stars - a.stars || b.helpfulCount - a.helpfulCount);
    if (sort === "most_critical") items.sort((a, b) => a.stars - b.stars || b.helpfulCount - a.helpfulCount);
    if (sort === "most_recent") items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return page(items, url);
  }),

  http.post("*/v1/agents/:slug/reviews", async ({ params, request }) => {
    const f = await latency();
    if (f) return f;
    const body = (await request.json()) as { stars: number; title: string; body: string; tags?: string[] };
    const db = getDb();
    const review = {
      id: `rev-user-${Date.now()}`,
      agentSlug: String(params.slug),
      authorName: db.data.me.name,
      authorInitials: db.data.me.name.split(" ").map((w) => w[0]).slice(0, 2).join(""),
      stars: body.stars,
      title: body.title,
      body: body.body,
      tags: body.tags ?? [],
      verifiedRun: db.user.runs.some((r) => r.agentSlug === String(params.slug)),
      helpfulCount: 0,
      votedHelpful: false,
      createdAt: new Date().toISOString(),
      publisherResponse: null,
    };
    db.user.addedReviews.unshift(review);
    db.save();
    return ok(review, 201);
  }),

  http.post("*/v1/reviews/:id/votes", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    const id = String(params.id);
    const idx = db.user.helpfulVotes.indexOf(id);
    if (idx >= 0) db.user.helpfulVotes.splice(idx, 1);
    else db.user.helpfulVotes.push(id);
    db.save();
    return ok({ votedHelpful: idx < 0 });
  }),

  http.get("*/v1/teams", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    return page(getDb().data.teams, new URL(request.url));
  }),
  http.get("*/v1/teams/:slug", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const t = getDb().teamBySlug(String(params.slug));
    if (!t) return err("not_found", "Team not found.", 404);
    return ok(t);
  }),

  http.get("*/v1/tools", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    const url = new URL(request.url);
    const type = url.searchParams.get("type");
    const db = getDb();
    let items = db.data.tools.map((t) => ({
      ...t,
      connectionState: db.user.connections[t.slug] ?? null,
    }));
    if (type) items = items.filter((t) => t.type === type);
    return page(items, url);
  }),
  http.get("*/v1/tools/:slug", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    const t = db.toolBySlug(String(params.slug));
    if (!t) return err("not_found", "Tool not found.", 404);
    return ok({ ...t, connectionState: db.user.connections[t.slug] ?? null });
  }),
  http.post("*/v1/tools/:slug/connect", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    db.user.connections[String(params.slug)] = "connected";
    db.save();
    const t = db.toolBySlug(String(params.slug));
    return ok({ ...t, connectionState: "connected" });
  }),
  http.delete("*/v1/connections/:id", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    const slug = Object.keys(db.user.connections).find((k) => db.toolBySlug(k)?.id === String(params.id));
    if (slug) delete db.user.connections[slug];
    db.save();
    return new HttpResponse(null, { status: 204 });
  }),

  http.get("*/v1/editorial", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    return page(getDb().data.stories, new URL(request.url));
  }),
  http.get("*/v1/editorial/:slug", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const s = getDb().storyBySlug(String(params.slug));
    if (!s) return err("not_found", "Story not found.", 404);
    return ok(s);
  }),

  http.get("*/v1/publishers/:id", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    const p = db.publisherBySlug(String(params.id)) ?? db.data.publishers.find((x) => x.id === String(params.id));
    if (!p) return err("not_found", "Publisher not found.", 404);
    const mine = db.data.agents.filter((a) => a.publisher.id === p.id);
    return ok({ ...p, agents: mine.map(agentView) });
  }),

  http.get("*/v1/charts/:kind", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const ranked = chartRank(getDb().data, String(params.kind) as ChartKind);
    return ok({ items: ranked, total: ranked.length, hasMore: false, nextCursor: null });
  }),

  http.get("*/v1/search", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    const url = new URL(request.url);
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const db = getDb();
    const match = (s: string) => !q || s.toLowerCase().includes(q);
    const agents = db.data.agents.filter((a) => match(`${a.name} ${a.tagline} ${a.categories.join(" ")}`)).slice(0, 24).map(agentView).filter(Boolean);
    const teams = db.data.teams.filter((t) => match(`${t.name} ${t.summary}`)).slice(0, 12);
    const tools = db.data.tools.filter((t) => match(`${t.name} ${t.tagline}`)).slice(0, 12);
    const publishers = db.data.publishers.filter((p) => match(p.name)).slice(0, 8);
    return ok({ agents, teams, tools, publishers, total: agents.length + teams.length + tools.length + publishers.length });
  }),

  http.get("*/v1/search/autocomplete", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    const q = (new URL(request.url).searchParams.get("q") ?? "").toLowerCase();
    const db = getDb();
    const starts = (s: string) => s.toLowerCase().startsWith(q);
    return ok({
      agents: db.data.agents.filter((a) => starts(a.name) || a.name.toLowerCase().includes(q)).slice(0, 5).map((a) => ({ slug: a.slug, name: a.name })),
      teams: db.data.teams.filter((t) => starts(t.name)).slice(0, 3).map((t) => ({ slug: t.slug, name: t.name })),
      tools: db.data.tools.filter((t) => starts(t.name)).slice(0, 3).map((t) => ({ slug: t.slug, name: t.name })),
      publishers: db.data.publishers.filter((p) => starts(p.name)).slice(0, 3).map((p) => ({ slug: p.slug, name: p.name })),
      useCases: ["Email & Inbox", "Research", "Support", "Documents"].filter((c) => c.toLowerCase().includes(q)).map((name) => ({ slug: name, name })),
    });
  }),

  http.get("*/v1/installations", async () => {
    const f = await latency();
    if (f) return f;
    return ok(getDb().user.installed);
  }),
  http.post("*/v1/installations", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    const body = (await request.json()) as { agentSlug: string; approvalMode?: string; spendCapMinor?: number };
    const db = getDb();
    const agent = db.agentBySlug(body.agentSlug);
    if (!agent) return err("not_found", "Agent not found.", 404);
    const existing = db.user.installed.find((i) => i.agentSlug === body.agentSlug);
    if (existing) return ok(existing);
    const inst = {
      id: `inst-${Date.now()}`,
      agentSlug: body.agentSlug,
      agentName: agent.name,
      version: agent.version,
      state: "active" as const,
      approvalMode: (body.approvalMode as "ask_risky") ?? "ask_risky",
      spendCapMinor: body.spendCapMinor ?? null,
      schedule: null,
      updateAvailable: false,
    };
    db.user.installed.push(inst);
    db.save();
    return ok(inst, 201);
  }),
  http.patch("*/v1/installations/:id", async ({ params, request }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    const inst = db.user.installed.find((i) => i.id === String(params.id));
    if (!inst) return err("not_found", "Installation not found.", 404);
    const body = (await request.json()) as Record<string, unknown>;
    Object.assign(inst, body);
    db.save();
    return ok(inst);
  }),
  http.delete("*/v1/installations/:id", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    db.user.installed = db.user.installed.filter((i) => i.id !== String(params.id));
    db.save();
    return new HttpResponse(null, { status: 204 });
  }),

  http.get("*/v1/updates", async () => {
    const f = await latency();
    if (f) return f;
    return ok(getDb().user.installed.filter((i) => i.updateAvailable));
  }),
  http.post("*/v1/updates/apply", async () => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    for (const i of db.user.installed) {
      i.updateAvailable = false;
      i.newScopes = undefined;
    }
    db.save();
    return ok({ updated: true });
  }),

  http.get("*/v1/wishlist", async () => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    return ok(db.user.wishlist.map((s) => db.agentBySlug(s)).filter(Boolean));
  }),
  http.post("*/v1/wishlist/:slug", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    const slug = String(params.slug);
    if (!db.user.wishlist.includes(slug)) db.user.wishlist.push(slug);
    db.save();
    return ok({ wishlisted: true });
  }),
  http.delete("*/v1/wishlist/:slug", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    db.user.wishlist = db.user.wishlist.filter((s) => s !== String(params.slug));
    db.save();
    return new HttpResponse(null, { status: 204 });
  }),

  http.get("*/v1/approvals", async () => {
    const f = await latency();
    if (f) return f;
    return ok(getDb().user.approvals.filter((a) => a.state === "pending"));
  }),
  http.post("*/v1/approvals/:id/decide", async ({ params, request }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    const body = (await request.json()) as { decision: "approved" | "edited" | "denied" };
    const a = db.user.approvals.find((x) => x.id === String(params.id));
    if (!a) return err("not_found", "Approval not found.", 404);
    a.state = body.decision;
    db.save();
    return ok(a);
  }),

  http.get("*/v1/runs", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    const url = new URL(request.url);
    const status = url.searchParams.get("status");
    const db = getDb();
    let items = [...db.user.runs];
    if (status && status !== "all") items = items.filter((r) => r.status === status);
    return page(items, url);
  }),
  http.post("*/v1/runs", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    const body = (await request.json()) as { agentSlug: string; task: string; scenario?: string };
    const db = getDb();
    const agent = db.agentBySlug(body.agentSlug);
    if (!agent) return err("not_found", "Agent not found.", 404);
    const runId = `run-${Date.now()}`;
    // Mock-only deterministic fixture hook (e2e/demo seeding, like the
    // dev-panel forced modes): an explicit scenario in the create-run
    // body selects the simulated scenario instead of the runId hash.
    // The typed web client never sends this field.
    const scenario =
      body.scenario === "approval" || body.scenario === "success" || body.scenario === "failure"
        ? body.scenario
        : scenarioFor(runId);
    const events = simulateRun({
      runId,
      agentSlug: body.agentSlug,
      agentName: agent.name,
      task: body.task,
      scenario,
    });
    if (scenario === "approval") {
      db.user.approvals.unshift({
        id: `appr-${runId}`,
        runId,
        agentSlug: body.agentSlug,
        title: "Send the summary email?",
        preview: `Here is the summary you asked for.\n\n${body.task}\n\n— prepared by ${agent.name}`,
        details: { To: "you@example.com", Via: "Mailbox" },
        risk: "medium",
        expiresAt: new Date(Date.now() + 15 * 60000).toISOString(),
        state: "pending",
      });
    }
    db.user.runs.unshift({
      id: runId,
      agentSlug: body.agentSlug,
      agentName: agent.name,
      taskTitle: body.task.slice(0, 80),
      status: scenario === "failure" ? "failed" : "running",
      startedAt: new Date().toISOString(),
      durationMs: 90000,
      costMinor: 18,
    });
    // Stash scripted events for playback endpoint.
    (db as unknown as { scripts: Map<string, unknown> }).scripts ??= new Map();
    (db as unknown as { scripts: Map<string, unknown> }).scripts.set(runId, events);
    db.save();
    return ok({ runId, scenario }, 201);
  }),
  http.get("*/v1/runs/:id/script", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    const scripts = (db as unknown as { scripts?: Map<string, unknown> }).scripts;
    const script = scripts?.get(String(params.id));
    if (!script) return err("not_found", "Run script not found.", 404);
    return ok({ events: script });
  }),
  // S-UI event feed (mock twin of GET /v1/runs/:id/events): raw script
  // events including ui.render demo ops the typed reducer ignores.
  http.get("*/v1/runs/:id/events", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    const script = (db as unknown as { scripts?: Map<string, Array<{ event: unknown }>> }).scripts?.get(
      String(params.id),
    );
    if (!script) return err("not_found", "Run events not found.", 404);
    return ok({ items: script.map((entry) => entry.event) });
  }),
  http.post("*/v1/runs/:id/resume", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    return ok({ id: String(params.id), status: "running" });
  }),
  http.post("*/v1/runs/:id/stop", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    return ok({ id: String(params.id), status: "stopped" });
  }),
  http.post("*/v1/agents/:slug/trials", async ({ params, request }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    const agent = db.agentBySlug(String(params.slug));
    if (!agent) return err("not_found", "Agent not found.", 404);
    const body = (await request.json()) as { task: string };
    const used = db.user.trialUsed[agent.slug] ?? 0;
    const allowed = agent.pricing.trialRunCount ?? 0;
    if (used >= allowed) return err("trial_exhausted", "No trial runs left for this agent.", 409);
    db.user.trialUsed[agent.slug] = used + 1;
    const runId = `trial-${Date.now()}`;
    const events = simulateRun({
      runId,
      agentSlug: agent.slug,
      agentName: agent.name,
      task: body.task,
      scenario: "success",
    });
    (db as unknown as { scripts: Map<string, unknown> }).scripts ??= new Map();
    (db as unknown as { scripts: Map<string, unknown> }).scripts.set(runId, events);
    db.save();
    return ok({ runId, trialsLeft: allowed - used - 1 }, 201);
  }),

  http.get("*/v1/billing/credits", async () => {
    const f = await latency();
    if (f) return f;
    return ok(getDb().data.me);
  }),
  http.get("*/v1/billing/ledger", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    return page(getDb().data.ledger, new URL(request.url));
  }),
  http.get("*/v1/billing/invoices", async () => {
    const f = await latency();
    if (f) return f;
    return page(getDb().data.invoices, new URL("http://x/v1/billing/invoices"));
  }),
  http.get("*/v1/billing/payment-methods", async () => {
    const f = await latency();
    if (f) return f;
    return ok({ items: getDb().data.paymentMethods });
  }),
  http.delete("*/v1/billing/payment-methods/:id", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    db.data.paymentMethods = db.data.paymentMethods.filter((m) => m.id !== String(params.id));
    return new HttpResponse(null, { status: 204 });
  }),
  http.post("*/v1/billing/topup", async () => {
    const f = await latency();
    if (f) return f;
    return ok({ status: "session_created", sessionUrl: "https://example.com/checkout" }, 201);
  }),
  http.post("*/v1/redeem", async () => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    db.data.me.creditsMinor += 500;
    return ok({ creditedMinor: 500, balanceMinor: db.data.me.creditsMinor });
  }),

  http.get("*/v1/audit", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    return page(getDb().data.audit, new URL(request.url));
  }),

  http.get("*/v1/notifications", async () => {
    const f = await latency();
    if (f) return f;
    return page(getDb().data.notifications, new URL("http://x/v1/notifications"));
  }),
  http.post("*/v1/notifications/read", async () => {
    const f = await latency();
    if (f) return f;
    for (const n of getDb().data.notifications) n.read = true;
    return ok({ read: true });
  }),

  http.post("*/v1/me/export", async () => {
    const f = await latency();
    if (f) return f;
    return ok({ requestId: `exp-${Date.now()}`, status: "queued" }, 202);
  }),
  http.delete("*/v1/me/run-history", async () => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    db.user.runs = [];
    db.save();
    return new HttpResponse(null, { status: 204 });
  }),

  http.get("*/v1/billing/subscriptions", async () => {
    const f = await latency();
    if (f) return f;
    return ok(getDb().user.subscriptions);
  }),
  http.post("*/v1/billing/subscriptions", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    const body = (await request.json()) as { planId: string };
    const db = getDb();
    const plans: Record<string, { planName: string; priceMinor: number }> = {
      plus: { planName: "AgentStore Plus", priceMinor: 1200 },
      pro: { planName: "Pro", priceMinor: 2900 },
      team: { planName: "Team", priceMinor: 5900 },
    };
    const plan = plans[body.planId] ?? plans.plus!;
    const renews = new Date(Date.now() + 30 * 86400000).toISOString();
    const sub = {
      id: `sub-${Date.now()}`,
      planId: body.planId,
      planName: plan.planName,
      priceMinor: plan.priceMinor,
      currency: "USD",
      state: "active" as const,
      renewsAt: renews,
      cancelAt: null,
    };
    db.user.subscriptions.unshift(sub);
    if (body.planId === "plus") db.data.me.plan = "plus";
    db.save();
    return ok(sub, 201);
  }),
  http.delete("*/v1/billing/subscriptions/:id", async ({ params }) => {
    const f = await latency();
    if (f) return f;
    const db = getDb();
    const sub = db.user.subscriptions.find((s) => s.id === String(params.id));
    if (sub) {
      sub.state = "cancelled";
      sub.cancelAt = sub.renewsAt;
      sub.renewsAt = null;
      db.save();
    }
    return ok(sub ?? { ok: true });
  }),

  http.post("*/v1/auth/login", async ({ request }) => {
    const f = await latency();
    if (f) return f;
    const body = (await request.json()) as { email?: string; password?: string };
    if (body.password === "wrong-password") {
      return err("invalid_credentials", "Email or password is incorrect.", 401);
    }
    return ok({ userId: "user-asha", status: "authenticated" });
  }),
  http.post("*/v1/auth/signup", async () => {
    const f = await latency();
    if (f) return f;
    return ok({ userId: "user-asha", status: "authenticated" }, 201);
  }),
  http.post("*/v1/auth/recovery/request", async () => {
    const f = await latency();
    if (f) return f;
    return ok({ sent: true }, 202);
  }),
  http.post("*/v1/auth/logout", async () => {
    const f = await latency();
    if (f) return f;
    return ok({ signedOut: true });
  }),
];
