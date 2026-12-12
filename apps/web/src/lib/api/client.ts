/**
 * Typed API client (brief §11). One implementation speaks HTTP; in mock
 * mode MSW intercepts the same URLs, so swapping mock→real needs no UI
 * change. Errors map to typed kinds the UI can act on.
 */
import {
  AgentDetailSchema,
  AgentSummarySchema,
  AuditEventSchema,
  ChartKindSchema,
  InvoiceSchema,
  LedgerEntrySchema,
  MeSchema,
  NotificationSchema,
  PageSchema,
  PaymentMethodSchema,
  PublisherSchema,
  RankedAgentSchema,
  ReviewSchema,
  RunSummarySchema,
  SubscriptionSchema,
  SearchResultSchema,
  StorySchema,
  TeamSchema,
  ToolSchema,
  type ChartKind,
  type SearchParams,
} from "./contract";
import { z } from "zod";

export type ApiErrorKind =
  | "network"
  | "permission"
  | "not_found"
  | "rate_limit"
  | "server"
  | "validation";

export class ApiError extends Error {
  kind: ApiErrorKind;
  status: number;
  constructor(kind: ApiErrorKind, status: number, message: string) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

const BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? "";

/**
 * M3 hybrid mode: when NEXT_PUBLIC_API_BASE_URL is set, the paths
 * classified below go to the real API. Everything else is NOT served
 * by the mock in real mode (MockProvider disables MSW entirely when a
 * base URL is configured) — `request` fails it with an honest error
 * instead of silently falling back to mock or same-origin data.
 * Unset = full mock (tests/CI).
 */
export function isRealPath(path: string, realBase: string = BASE): boolean {
  if (!realBase) return false;
  if (path === "/v1/agents" || path.startsWith("/v1/agents?")) return true;
  if (/^\/v1\/agents\/[^/?]+\/?(\?.*)?$/.test(path)) return true;
  if (path.startsWith("/v1/publishers/")) return true;
  if (path === "/v1/categories" || path.startsWith("/v1/categories?")) return true;
  if (path === "/v1/search" || path.startsWith("/v1/search?")) return true;
  if (path.startsWith("/v1/search/autocomplete")) return true;
  if (path.startsWith("/v1/search/facets")) return true;
  if (path.startsWith("/v1/billing/")) return true;
  if (path === "/v1/redeem") return true;
  if (path === "/v1/installations" || path.startsWith("/v1/installations?")) return true;
  if (/^\/v1\/installations\/[^/]+$/.test(path)) return true;
  if (path === "/v1/updates" || path === "/v1/updates/apply") return true;
  if (/^\/v1\/agents\/[^/]+\/trials$/.test(path)) return true;
  if (/^\/v1\/agents\/[^/]+\/waitlist$/.test(path)) return true;
  if (/^\/v1\/agents\/[^/]+\/reviews(\?.*)?$/.test(path)) return true;
  if (/^\/v1\/reviews\/[^/]+\/votes$/.test(path)) return true;
  if (path === "/v1/teams" || /^\/v1\/teams\/[^/]+$/.test(path)) return true;
  if (path === "/v1/audit" || path === "/v1/notifications" || path === "/v1/notifications/read") return true;
  // Run Console S-UI (M4): run detail/events/control + approval decide
  // go to the real API when a base URL is configured. With no base URL
  // (mock mode) these stay same-origin and MSW serves them.
  if (/^\/v1\/runs\/[^/?]+(\/(events|resume|stop))?(\?.*)?$/.test(path)) return true;
  if (/^\/v1\/approvals\/[^/]+\/decide$/.test(path)) return true;
  if (/^\/v1\/workspaces\/[^/]+\/approvals(\?.*)?$/.test(path)) return true;
  // Device registry (C-2): the workspace Devices page reads/revokes
  // paired installs. Session cookie auth (credentials: include).
  if (path === "/v1/devices" || path.startsWith("/v1/devices?")) return true;
  if (/^\/v1\/devices\/[^/?]+\/revoke$/.test(path)) return true;
  return false;
}

/** True when NEXT_PUBLIC_API_BASE_URL is set (real-catalog hybrid mode). */
export function isRealApiMode(): boolean {
  return Boolean(BASE);
}

/**
 * Launch gate: in real mode (base URL configured), a path that
 * `isRealPath` does not classify as real must never fall back to the
 * MSW mock or to a same-origin fetch (there are no Next API routes —
 * that would surface the web app's own 404 as if it were API data).
 * Pure + exported so the routing contract stays unit-testable.
 */
export function isBlockedInRealMode(path: string, realBase: string = BASE): boolean {
  return Boolean(realBase) && !isRealPath(path, realBase);
}

function assertNotBlockedInRealMode(path: string): void {
  if (isBlockedInRealMode(path)) {
    throw new ApiError(
      "server",
      503,
      "This section is not connected to the live API yet. Please try again later.",
    );
  }
}

const credsFor = (path: string): RequestCredentials => (isRealPath(path) ? "include" : "same-origin");

export function urlFor(path: string): string {
  return `${isRealPath(path) ? BASE : ""}${path}`;
}

async function request<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  assertNotBlockedInRealMode(path);
  const real = isRealPath(path);
  let res: Response;
  try {
    res = await fetch(urlFor(path), {
      credentials: real ? "include" : "same-origin",
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
      ...init,
    });
  } catch {
    throw new ApiError("network", 0, "You appear to be offline. Cached pages stay readable; actions are paused.");
  }
  if (!res.ok) {
    let message = `Request failed (${res.status}).`;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      if (body.error?.message) message = body.error.message;
    } catch {
      /* keep generic message */
    }
    const kind: ApiErrorKind =
      res.status === 404 ? "not_found"
      : res.status === 401 || res.status === 403 ? "permission"
      : res.status === 409 ? "validation"
      : res.status === 429 ? "rate_limit"
      : "server";
    throw new ApiError(kind, res.status, message);
  }
  const json = (await res.json()) as unknown;
  return schema.parse(json);
}

function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

const AgentPage = PageSchema(AgentSummarySchema);
const TeamPage = PageSchema(TeamSchema);
const ToolPage = PageSchema(ToolSchema);
const StoryPage = PageSchema(StorySchema);
const ReviewPage = PageSchema(ReviewSchema);
const RunPage = PageSchema(RunSummarySchema);
const LedgerPage = PageSchema(LedgerEntrySchema);
const InvoicePage = PageSchema(InvoiceSchema);
const AuditPage = PageSchema(AuditEventSchema);
const NotifPage = PageSchema(NotificationSchema);
const ChartsPage = z.object({
  items: z.array(RankedAgentSchema),
  total: z.number(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
});

/**
 * Device registry (C-2), typed locally on purpose: the API contract is
 * `GET /v1/devices → { devices, total }` and
 * `POST /v1/devices/:id/revoke → { deviceId, status: "revoked" }`
 * (apps/api/src/routes/devices.ts). `updatedAt` is optional because
 * the list response schema there does not declare it. Session-cookie
 * auth like every other workspace call — no bearer handling in web.
 */
export const DeviceStatusSchema = z.enum(["active", "revoked"]);
export type DeviceStatus = z.infer<typeof DeviceStatusSchema>;

export const DeviceSchema = z.object({
  deviceId: z.string(),
  name: z.string(),
  os: z.string(),
  arch: z.string(),
  coreVersion: z.string().nullable(),
  publicKeyFingerprint: z.string(),
  status: DeviceStatusSchema,
  lastSeenAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
});
export type Device = z.infer<typeof DeviceSchema>;

export const DeviceListSchema = z.object({
  devices: z.array(DeviceSchema),
  total: z.number().int(),
});
export type DeviceList = z.infer<typeof DeviceListSchema>;

export const RevokeDeviceResultSchema = z.object({
  deviceId: z.string(),
  status: z.literal("revoked"),
});
export type RevokeDeviceResult = z.infer<typeof RevokeDeviceResultSchema>;

/** First 8 … last 4 of a public-key fingerprint (full value stays in `title`). */
export function shortFingerprint(fingerprint: string): string {
  const fp = fingerprint.trim();
  if (fp.length <= 12) return fp;
  return `${fp.slice(0, 8)}…${fp.slice(-4)}`;
}

/** Plain-language status text — chips always pair this with a dot, never color alone. */
export function deviceStatusLabel(status: string): string {
  if (status === "active") return "Active";
  if (status === "revoked") return "Revoked";
  return status;
}

/** 401 from the device routes means signed out: the page shows the sign-in gate. */
export function isDeviceUnauthorized(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

/**
 * Apply a server-confirmed revoke result to a cached list (post-await,
 * never optimistic). Pure: the input list is not mutated.
 */
export function applyDeviceRevoke(list: DeviceList, result: RevokeDeviceResult): DeviceList {
  return {
    total: list.total,
    devices: list.devices.map((d) =>
      d.deviceId === result.deviceId ? { ...d, status: result.status } : d,
    ),
  };
}

/**
 * Rank real catalog agents for a chart kind (M3: charts from stored
 * data). Pure + exported for tests; mirrors the mock handler's kinds.
 */
export function rankAgents(kind: ChartKind, items: import("./contract").AgentSummary[]) {
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  let ranked: typeof items;
  switch (kind) {
    case "free":
      ranked = items.filter((i) => i.pricing.model === "free").sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || byName(a, b));
      break;
    case "paid":
      ranked = items.filter((i) => i.pricing.model !== "free").sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || byName(a, b));
      break;
    case "trending":
      ranked = [...items].sort((a, b) => b.ratingCount - a.ratingCount || byName(a, b));
      break;
    case "success_rate":
      ranked = [...items].sort((a, b) => (b.successRate ?? -1) - (a.successRate ?? -1) || byName(a, b));
      break;
    case "fastest":
      ranked = items
        .filter((i): i is typeof i & { avgTaskSeconds: number } => i.avgTaskSeconds !== null)
        .sort((a, b) => a.avgTaskSeconds - b.avgTaskSeconds || byName(a, b));
      break;
    case "cheapest":
      ranked = items
        .filter((i): i is typeof i & { costPerTaskMinor: number } => i.costPerTaskMinor !== null)
        .sort((a, b) => a.costPerTaskMinor - b.costPerTaskMinor || byName(a, b));
      break;
  }
  return ranked.slice(0, 10).map((item, idx) => ({ ...item, rank: idx + 1, rankDelta: 0 }));
}

export const api = {
  me: () => request("/v1/me", MeSchema),
  agents: (params: Partial<SearchParams> = {}) => {
    if (!BASE) return request(`/v1/agents${qs({ ...params })}`, AgentPage);
    // Real API subset (M3): search-history/type/integration filters are
    // search-level concerns (M4) and are not sent to the catalog API.
    return request(
      `/v1/agents${qs({
        q: params.q,
        category: params.category,
        pricingModel: params.pricingModel,
        sort: params.sort,
        cursor: params.cursor ?? undefined,
        limit: params.limit,
        minRating: params.minRating,
        verified: params.verified,
        autonomy: params.autonomy,
        modelTier: params.modelTier,
        maxCostMinor: params.maxCostMinor,
        maxTaskSeconds: params.maxTaskSeconds,
      })}`,
      AgentPage,
    );
  },
  categories: () =>
    request(
      "/v1/categories",
      z.object({ items: z.array(z.object({ name: z.string(), count: z.number().int() })) }),
    ),
  agent: (slug: string) => request(`/v1/agents/${slug}`, AgentDetailSchema),
  agentReviews: (slug: string, sort = "most_helpful", cursor?: string | null) =>
    request(`/v1/agents/${slug}/reviews${qs({ sort, cursor })}`, ReviewPage),
  postReview: (slug: string, body: { stars: number; title: string; body: string; tags?: string[] }) =>
    request(`/v1/agents/${slug}/reviews`, ReviewSchema, { method: "POST", body: JSON.stringify(body) }),
  voteReview: (id: string) =>
    request(`/v1/reviews/${id}/votes`, z.object({ votedHelpful: z.boolean() }), { method: "POST" }),
  teams: () => request(`/v1/teams`, TeamPage),
  team: (slug: string) => request(`/v1/teams/${slug}`, TeamSchema),
  tools: (type?: string) => request(`/v1/tools${qs({ type })}`, ToolPage),
  tool: (slug: string) => request(`/v1/tools/${slug}`, ToolSchema),
  connectTool: (slug: string) =>
    request(`/v1/tools/${slug}/connect`, ToolSchema, { method: "POST" }),
  stories: () => request(`/v1/editorial`, StoryPage),
  story: (slug: string) => request(`/v1/editorial/${slug}`, StorySchema),
  publisher: (slug: string) =>
    request(`/v1/publishers/${slug}`, PublisherSchema.extend({ agents: z.array(AgentSummarySchema).optional() })),
  charts: async (kind: ChartKind) => {
    if (!BASE) return request(`/v1/charts/${kind}`, ChartsPage);
    const page = await api.agents({ limit: 50 });
    return { items: rankAgents(kind, page.items), total: page.total, hasMore: false, nextCursor: null };
  },
  search: (params: SearchParams) => request(`/v1/search${qs({ ...params })}`, SearchResultSchema),
  autocomplete: (q: string) =>
    request(`/v1/search/autocomplete${qs({ q })}`, z.object({
      agents: z.array(z.object({ slug: z.string(), name: z.string() })),
      teams: z.array(z.object({ slug: z.string(), name: z.string() })),
      tools: z.array(z.object({ slug: z.string(), name: z.string() })),
      publishers: z.array(z.object({ slug: z.string(), name: z.string() })),
      useCases: z.array(z.object({ slug: z.string(), name: z.string() })),
    })),
  installations: () =>
    request(`/v1/installations`, z.array(z.object({
      id: z.string(), agentSlug: z.string(), agentName: z.string(), version: z.string(),
      state: z.enum(["active", "paused"]),
      approvalMode: z.enum(["ask_every_time", "ask_risky", "autonomous"]).optional(),
      spendCapMinor: z.number().int().nullable().optional(),
      updateAvailable: z.boolean().optional(),
      newScopes: z.array(z.string()).optional(),
    }))),
  install: (body: { agentSlug: string; approvalMode?: string; spendCapMinor?: number }) =>
    request(`/v1/installations`, z.object({ id: z.string(), agentSlug: z.string(), agentName: z.string(), version: z.string(), state: z.enum(["active", "paused"]) }), { method: "POST", body: JSON.stringify(body) }),
  patchInstallation: (id: string, body: Record<string, unknown>) =>
    request(`/v1/installations/${id}`, z.record(z.string(), z.unknown()), { method: "PATCH", body: JSON.stringify(body) }),
  removeInstallation: async (id: string) => {
    assertNotBlockedInRealMode(`/v1/installations/${id}`);
    const res = await fetch(urlFor(`/v1/installations/${id}`), { method: "DELETE", credentials: credsFor(`/v1/installations/${id}`) });
    if (!res.ok) throw new Error("remove_failed");
  },
  updates: () =>
    request(`/v1/updates`, z.array(z.object({ id: z.string(), agentSlug: z.string(), agentName: z.string(), version: z.string(), state: z.enum(["active", "paused"]), updateAvailable: z.boolean().optional(), newScopes: z.array(z.string()).optional() }))),
  applyUpdates: () => request(`/v1/updates/apply`, z.object({ updated: z.boolean() }), { method: "POST" }),
  wishlist: () => request(`/v1/wishlist`, z.array(AgentSummarySchema)),
  addWishlist: (slug: string) => request(`/v1/wishlist/${slug}`, z.object({ wishlisted: z.boolean() }), { method: "POST" }),
  removeWishlist: async (slug: string) => {
    assertNotBlockedInRealMode(`/v1/wishlist/${slug}`);
    const res = await fetch(urlFor(`/v1/wishlist/${slug}`), { method: "DELETE", credentials: credsFor(`/v1/wishlist/${slug}`) });
    if (!res.ok) throw new Error("remove_failed");
  },
  approvals: () =>
    request(`/v1/approvals`, z.array(z.object({
      id: z.string(), runId: z.string(), agentSlug: z.string(), title: z.string(),
      preview: z.string(), details: z.record(z.string(), z.string()), risk: z.enum(["low", "medium", "high"]),
      expiresAt: z.string(), state: z.enum(["pending", "approved", "edited", "denied", "expired"]),
    }))),
  decideApproval: (id: string, decision: "approved" | "edited" | "denied") =>
    request(`/v1/approvals/${id}/decide`, z.object({ id: z.string() }), { method: "POST", body: JSON.stringify({ decision }) }),
  runs: (status?: string) => request(`/v1/runs${qs({ status })}`, RunPage),
  startRun: (body: { agentSlug: string; task: string }) =>
    request(`/v1/runs`, z.object({ runId: z.string(), scenario: z.string() }), { method: "POST", body: JSON.stringify(body) }),
  runScript: (runId: string) =>
    request(`/v1/runs/${runId}/script`, z.object({ events: z.array(z.object({ delayMs: z.number(), event: z.record(z.string(), z.unknown()) })) })),
  /** Raw persisted events (real API: GET /v1/runs/:id/events). Tolerated
   *  as unknown records — the S-UI layer derives typed state + hints. */
  runEvents: (runId: string) =>
    request(`/v1/runs/${runId}/events`, z.object({ items: z.array(z.record(z.string(), z.unknown())) })),
  resumeRun: (runId: string) =>
    request(`/v1/runs/${runId}/resume`, z.object({ id: z.string(), status: z.string() }), { method: "POST" }),
  stopRun: (runId: string) =>
    request(`/v1/runs/${runId}/stop`, z.object({ id: z.string(), status: z.string() }), { method: "POST" }),
  startTrial: (slug: string, task: string) =>
    request(`/v1/agents/${slug}/trials`, z.object({ runId: z.string(), trialsLeft: z.number() }), { method: "POST", body: JSON.stringify({ task }) }),
  ledger: () => request(`/v1/billing/ledger`, LedgerPage),
  invoices: () => request(`/v1/billing/invoices`, InvoicePage),
  paymentMethods: () => request(`/v1/billing/payment-methods`, z.object({ items: z.array(PaymentMethodSchema) })),
  deletePaymentMethod: async (id: string) => {
    assertNotBlockedInRealMode(`/v1/billing/payment-methods/${id}`);
    const res = await fetch(urlFor(`/v1/billing/payment-methods/${id}`), {
      method: "DELETE",
      credentials: credsFor(`/v1/billing/payment-methods/${id}`),
    });
    if (!res.ok) throw new Error("delete_failed");
  },
  disconnectConnection: async (id: string) => {
    assertNotBlockedInRealMode(`/v1/connections/${id}`);
    const res = await fetch(urlFor(`/v1/connections/${id}`), {
      method: "DELETE",
      credentials: credsFor(`/v1/connections/${id}`),
    });
    if (!res.ok) throw new Error("disconnect_failed");
  },
  topup: () =>
    request(`/v1/billing/topup`, z.object({ status: z.string(), sessionUrl: z.string().optional() }), { method: "POST", body: JSON.stringify({ amountMinor: 1000, currency: "USD" }) }),
  redeem: (code: string) =>
    request(`/v1/redeem`, z.object({ creditedMinor: z.number(), balanceMinor: z.number() }), { method: "POST", body: JSON.stringify({ code }) }),
  audit: () => request(`/v1/audit`, AuditPage),
  notifications: () => request(`/v1/notifications`, NotifPage),
  markRead: () => request(`/v1/notifications/read`, z.object({ read: z.boolean() }), { method: "POST", body: JSON.stringify({}) }),
  exportData: () => request(`/v1/me/export`, z.object({ requestId: z.string(), status: z.string() }), { method: "POST", body: JSON.stringify({}) }),
  deleteRunHistory: async () => {
    assertNotBlockedInRealMode("/v1/me/run-history");
    const res = await fetch(urlFor("/v1/me/run-history"), { method: "DELETE", credentials: credsFor("/v1/me/run-history") });
    if (!res.ok) throw new Error("delete_failed");
  },
  deleteAccount: async () => {
    assertNotBlockedInRealMode("/v1/me");
    const res = await fetch(urlFor("/v1/me"), {
      method: "DELETE",
      credentials: credsFor("/v1/me"),
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    if (!res.ok) throw new Error("delete_failed");
  },
  report: (slug: string, body: { reason: string; details: string; versionId?: string }) =>
    request(`/v1/agents/${slug}/reports`, z.object({ reportId: z.string(), status: z.string() }), { method: "POST", body: JSON.stringify(body) }),
  sampleRun: (slug: string) =>
    request(`/v1/agents/${slug}/sample-run`, z.object({ events: z.array(z.object({ delayMs: z.number(), event: z.record(z.string(), z.unknown()) })) })),
  subscriptions: () => request(`/v1/billing/subscriptions`, z.array(SubscriptionSchema)),
  subscribe: (planId: string) =>
    request(`/v1/billing/subscriptions`, SubscriptionSchema, { method: "POST", body: JSON.stringify({ planId }) }),
  cancelSubscription: (id: string) =>
    request(`/v1/billing/subscriptions/${id}`, z.record(z.string(), z.unknown()), { method: "DELETE" }),
  login: (body: { email: string; password: string }) =>
    request(`/v1/auth/login`, z.object({ userId: z.string(), status: z.string() }), { method: "POST", body: JSON.stringify(body) }),
  signup: (body: { email: string; password: string; name?: string }) =>
    request(`/v1/auth/signup`, z.object({ userId: z.string(), status: z.string() }), { method: "POST", body: JSON.stringify(body) }),
  recoveryRequest: (email: string) =>
    request(`/v1/auth/recovery/request`, z.object({ sent: z.boolean() }), { method: "POST", body: JSON.stringify({ email }) }),
  logout: () =>
    request(`/v1/auth/logout`, z.object({ signedOut: z.boolean() }), { method: "POST", body: JSON.stringify({}) }),
  listDevices: () => request(`/v1/devices`, DeviceListSchema),
  revokeDevice: (deviceId: string) =>
    request(`/v1/devices/${deviceId}/revoke`, RevokeDeviceResultSchema, { method: "POST" }),
};

export { ChartKindSchema };
