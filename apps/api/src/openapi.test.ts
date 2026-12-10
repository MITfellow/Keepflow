import { afterAll, describe, expect, it } from "vitest";
import { buildApp, configFromEnv } from "./index.js";

/**
 * OpenAPI pipeline (M0): the served spec is generated from route schemas.
 * Fails if any shipped route disappears from the document.
 */
describe("openapi generation", () => {
  const app = buildApp(configFromEnv({}));

  afterAll(async () => {
    await app.close();
  });

  // Generation walks every shipped route (~150 incl. /dev/v1); on a loaded
  // dev machine that exceeds the 5s default — budget accordingly.
  it("serves an OpenAPI 3 document covering the shipped routes", { timeout: 60_000 }, async () => {
    const res = await app.inject({ method: "GET", url: "/openapi.json" });
    expect(res.statusCode).toBe(200);
    const spec = res.json() as {
      openapi: string;
      info: { title: string };
      paths: Record<string, unknown>;
    };
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.info.title).toBe("AgentStore API");
    for (const path of [
      "/healthz",
      "/readyz",
      "/v1/meta",
      "/v1/auth/signup",
      "/v1/auth/login",
      "/v1/auth/logout",
      "/v1/auth/session",
      "/v1/me",
      "/v1/workspaces",
      "/v1/workspaces/{id}",
      "/v1/workspaces/{id}/members",
      "/v1/workspaces/{id}/invites",
      "/v1/workspaces/{id}/invites/{inviteId}",
      "/v1/agents",
      "/v1/agents/{slug}",
      "/v1/agents/{slug}/versions/{version}",
      "/v1/publishers/{slug}",
      "/v1/categories",
      "/v1/search",
      "/v1/search/autocomplete",
      "/v1/search/facets",
      "/v1/workspaces/{id}/grants",
      "/v1/workspaces/{id}/grants/{grantId}",
      "/v1/workspaces/{id}/policy/evaluate",
      "/v1/workspaces/{id}/kill-switch",
      "/v1/workspaces/{id}/runs/{runId}/approvals",
      "/v1/workspaces/{id}/approvals",
      "/v1/approvals/{id}/decide",
      "/v1/tools",
      "/v1/tools/{slug}",
      "/v1/workspaces/{id}/tools",
      "/v1/workspaces/{id}/tools/{toolSlug}/connect",
      "/v1/workspaces/{id}/tools/{toolSlug}/execute",
      "/v1/workspaces/{id}/runs",
      "/v1/runs",
      "/v1/runs/{id}",
      "/v1/runs/{id}/events",
      "/v1/runs/{id}/events/stream",
      "/v1/runs/{id}/resume",
      "/v1/runs/{id}/stop",
      "/v1/billing/ledger",
      "/v1/billing/invoices",
      "/v1/billing/topup",
      "/v1/billing/subscriptions",
      "/v1/billing/subscriptions/{id}",
      "/v1/billing/payment-methods",
      "/v1/redeem",
      "/v1/billing/reconcile",
      "/v1/billing/webhooks/{provider}",
      "/v1/workspaces/{id}/installations",
      "/v1/workspaces/{id}/installations/{installationId}",
      "/v1/workspaces/{id}/updates",
      "/v1/workspaces/{id}/updates/apply",
      "/v1/workspaces/{id}/schedules",
      "/v1/workspaces/{id}/schedules/{scheduleId}",
      "/v1/workspaces/{id}/schedules/run-due",
      "/v1/workspaces/{id}/agents/{slug}/trials",
      "/v1/workspaces/{id}/waitlist",
      "/v1/agents/{slug}/waitlist",
      "/v1/installations",
      "/v1/installations/{id}",
      "/v1/updates",
      "/v1/updates/apply",
      "/v1/agents/{slug}/trials",
      "/v1/agents/{slug}/reviews",
      "/v1/reviews/{id}/votes",
      "/v1/agents/{slug}/stats",
      "/v1/agents/{slug}/trust",
      "/v1/agents/{slug}/evals",
      "/v1/agents/{slug}/evals/run",
      "/v1/agents/{slug}/related",
      "/v1/teams",
      "/v1/teams/{slug}",
      "/v1/workspaces/{id}/teams/{slug}/install",
      "/v1/workspaces/{id}/teams/{slug}/runs",
      "/v1/workspaces/{id}/team-runs/{runId}",
      "/v1/workspaces/{id}/team-runs/{runId}/resume",
      "/v1/workspaces/{id}/audit",
      "/v1/workspaces/{id}/audit/export",
      "/v1/workspaces/{id}/notifications",
      "/v1/workspaces/{id}/notifications/read-all",
      "/v1/workspaces/{id}/settings",
      "/v1/audit",
      "/v1/notifications",
      "/v1/notifications/read",
      "/v1/me/export",
      "/v1/me/run-history",
      "/v1/me",
    ]) {
      expect(spec.paths, path).toHaveProperty(path);
    }
  });
});
