/**
 * One-click demo login for local checking (developer portal).
 *
 * Visible only when NEXT_PUBLIC_DEMO_LOGIN=1 is set at build time
 * (local .env.local) — never enable in production: the demo account is
 * a shared fake with a published password. The flow is idempotent on a
 * fresh database: sign up if needed, sign in, ensure an organization
 * exists, store it as the active org, and seed one demo agent when the
 * org has none — then the caller routes into the portal.
 */
import { devApiRequest, DevApiError, storeOrgId } from "./devApi";

export const DEMO_LOGIN_ENABLED = process.env.NEXT_PUBLIC_DEMO_LOGIN === "1";
export const DEMO_EMAIL = "dev@agentstore.demo";
const DEMO_PASSWORD = "DemoDev12345!";

interface OrgListItem {
  id: string;
  slug?: string;
  name?: string;
}

export async function demoLogin(): Promise<{ orgId: string; orgSlug?: string }> {
  // 1) Account: sign up on a fresh database, sign in when it exists.
  try {
    await devApiRequest("/v1/auth/signup", {
      method: "POST",
      body: { name: "Demo Developer", email: DEMO_EMAIL, password: DEMO_PASSWORD },
    });
  } catch (err) {
    if (!(err instanceof DevApiError) || (err.status !== 409 && err.status !== 422)) throw err;
    await devApiRequest("/v1/auth/login", {
      method: "POST",
      body: { email: DEMO_EMAIL, password: DEMO_PASSWORD },
    });
  }

  // 2) Organization: first membership, else create the demo org.
  const list = await devApiRequest<{ items?: OrgListItem[] }>("/dev/v1/organizations");
  let org = (list.items ?? [])[0];
  if (!org) {
    org = await devApiRequest<OrgListItem>("/dev/v1/organizations", {
      method: "POST",
      body: { name: "Demo Publisher Org" },
    });
  }
  storeOrgId(org.id, org.slug);

  // 3) Seed one demo agent when the org is empty (best-effort).
  try {
    const agents = await devApiRequest<{ items?: unknown[] }>(
      `/dev/v1/organizations/${org.id}/agents`,
    );
    if ((agents.items ?? []).length === 0) {
      await devApiRequest(`/dev/v1/organizations/${org.id}/agents`, {
        method: "POST",
        body: {
          slug: "demo-assistant",
          name: "Demo Assistant",
          tagline: "A friendly demo agent for checking the portal",
          category: "productivity",
        },
      });
    }
  } catch {
    // Seeding is cosmetic — login itself already succeeded.
  }

  return { orgId: org.id, orgSlug: org.slug };
}
