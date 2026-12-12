/**
 * Shared API contract (M0): the single Zod source of truth for the
 * /v1 API, consumed by apps/web (client parsing) and apps/api
 * (server validation). Schemas mirror docs/openapi.yaml; the OpenAPI
 * pipeline (M0+) generates docs/openapi.yaml from Fastify route
 * schemas and CI enforces no-diff.
 *
 * This file was extracted from apps/web/src/lib/api/contract.ts at M0
 * start; web keeps a re-export shim so imports are unchanged.
 */
import { z } from "zod";

/**
 * Typed API contract (brief §11): one source of truth shared by the UI,
 * the mock layer, and (later) the real backend. Schemas mirror
 * docs/openapi.yaml; swapping mock→real needs no UI change.
 */

export const IdSchema = z.string().min(1);
export type Id = z.infer<typeof IdSchema>;

export const PricingModelSchema = z.enum(["free", "per_run", "subscription", "usage"]);
export type PricingModel = z.infer<typeof PricingModelSchema>;

export const PricingSchema = z.object({
  model: PricingModelSchema,
  amountMinor: z.number().int().nonnegative().nullable().optional(),
  currency: z.string().nullable().optional(),
  displayText: z.string(),
  trialRunCount: z.number().int().min(0).max(10).optional(),
  maxCostPerRunMinor: z.number().int().nonnegative().nullable().optional(),
});
export type Pricing = z.infer<typeof PricingSchema>;

export const CapabilityTierSchema = z.enum(["fast-small", "balanced", "deep-reasoning"]);
export type CapabilityTier = z.infer<typeof CapabilityTierSchema>;

export const PublisherSchema = z.object({
  id: IdSchema,
  slug: z.string(),
  name: z.string(),
  verified: z.boolean(),
  bio: z.string().optional(),
  websiteUrl: z.string().optional(),
  agentCount: z.number().int().nonnegative().optional(),
  avgRating: z.number().nullable().optional(),
  totalRuns: z.number().int().nonnegative().optional(),
  trustScore: z.number().nullable().optional(),
});
export type Publisher = z.infer<typeof PublisherSchema>;

export const PermissionScopeSchema = z.object({
  scope: z.string(),
  resourcePattern: z.string(),
  risk: z.enum(["low", "medium", "high"]),
  justification: z.string(),
  alwaysRequiresApproval: z.boolean(),
  optional: z.boolean().optional(),
});
export type PermissionScope = z.infer<typeof PermissionScopeSchema>;

/* ------------------------------------------------------------------ */
/* Manifest runtime locations + local block (P2 C-3, ADR-0021).        */
/* Optional and additive: absent `runtimeLocations` means cloud-only   */
/* (existing manifests unchanged). The `local` block is PUBLIC         */
/* publisher-declared information — it must never carry secrets;       */
/* shape here is length/control/host-shape only, semantic safety       */
/* rules (cross-field, traversal, secret-like) live in the API         */
/* package validator Layer 2.                                          */
/* ------------------------------------------------------------------ */

export const RUNTIME_LOCATIONS = ["cloud", "local"] as const;
export const RuntimeLocationSchema = z.enum(RUNTIME_LOCATIONS);
export type RuntimeLocation = z.infer<typeof RuntimeLocationSchema>;

export const LOCAL_OPERATING_SYSTEMS = ["darwin", "linux", "win32"] as const;
export const LocalOperatingSystemSchema = z.enum(LOCAL_OPERATING_SYSTEMS);
export type LocalOperatingSystem = z.infer<typeof LocalOperatingSystemSchema>;

export const LOCAL_ARCHITECTURES = ["arm64", "x64", "universal"] as const;
export const LocalArchitectureSchema = z.enum(LOCAL_ARCHITECTURES);
export type LocalArchitecture = z.infer<typeof LocalArchitectureSchema>;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function hasUniqueValues(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length;
}

/** Bounded, non-empty, single-line local-manifest string. */
function localText(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine((v) => !CONTROL_CHARS_RE.test(v), {
      message: "Local manifest strings must not contain control characters.",
    });
}

/** host[:port] with DNS-label host (or IPv4), port 1-65535 when present. */
function isValidNetworkDestination(value: string): boolean {
  const match = /^([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?$/.exec(value);
  if (!match) return false;
  const host = match[1] as string;
  if (host.length === 0 || host.length > 253) return false;
  if (match[2] !== undefined) {
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return host.split(".").every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
  );
}

const NetworkDestinationSchema = localText(253).refine(isValidNetworkDestination, {
  message: "Network destinations must use host[:port] shape with a valid port.",
});

export const ManifestLocalProjectAccessSchema = z.strictObject({
  reads: z.array(localText(300)).max(20).optional(),
  writes: z.array(localText(300)).max(20).optional(),
});
export type ManifestLocalProjectAccess = z.infer<typeof ManifestLocalProjectAccessSchema>;

export const ManifestLocalSchema = z.strictObject({
  operatingSystems: z
    .array(LocalOperatingSystemSchema)
    .min(1)
    .max(3)
    .refine(hasUniqueValues, { message: "Operating systems must be unique." })
    .optional(),
  architectures: z
    .array(LocalArchitectureSchema)
    .min(1)
    .max(3)
    .refine(hasUniqueValues, { message: "Architectures must be unique." })
    .optional(),
  projectAccess: ManifestLocalProjectAccessSchema.optional(),
  commands: z.array(localText(120)).max(50).optional(),
  networkDestinations: z.array(NetworkDestinationSchema).max(20).optional(),
  localTools: z.array(localText(80)).max(20).optional(),
  installers: z.array(localText(120)).max(10).optional(),
});
export type ManifestLocal = z.infer<typeof ManifestLocalSchema>;

export const AgentSummarySchema = z.object({
  id: IdSchema,
  slug: z.string(),
  name: z.string(),
  tagline: z.string(),
  avatarSeed: z.string(),
  publisher: PublisherSchema.pick({ id: true, slug: true, name: true, verified: true }),
  categories: z.array(z.string()),
  pricing: PricingSchema,
  rating: z.number().nullable(),
  ratingCount: z.number().int().nonnegative(),
  successRate: z.number().nullable(),
  successSample: z.number().int().nonnegative(),
  capabilityTier: CapabilityTierSchema,
  autonomyLevel: z.number().int().min(1).max(5),
  avgTaskSeconds: z.number().nullable(),
  costPerTaskMinor: z.number().int().nullable(),
  languages: z.array(z.string()),
  contentRating: z.enum(["everyone", "teen", "mature"]),
  regions: z.array(z.string()),
  updatedAt: z.string(),
  version: z.string(),
  waitlist: z.boolean().optional(),
  includedWithPlus: z.boolean().optional(),
  runtimeKind: z.enum(["declarative", "code"]).optional(),
  toolsUsed: z.array(z.string()).optional(),
  // P2 C-3 (ADR-0021): optional runtime locations + public local block.
  // Absent = cloud-only default; AgentDetail inherits via extend.
  runtimeLocations: z
    .array(RuntimeLocationSchema)
    .min(1)
    .max(2)
    .refine(hasUniqueValues, { message: "Runtime locations must be unique." })
    .optional(),
  local: ManifestLocalSchema.optional(),
});
export type AgentSummary = z.infer<typeof AgentSummarySchema>;

export const AgentVersionSchema = z.object({
  version: z.string(),
  publishedAt: z.string(),
  changelog: z.string(),
  current: z.boolean(),
});
export type AgentVersion = z.infer<typeof AgentVersionSchema>;

export const EvalSuiteSchema = z.object({
  name: z.string(),
  version: z.string(),
  score: z.number(),
  date: z.string(),
});
export type EvalSuite = z.infer<typeof EvalSuiteSchema>;

export const AgentDetailSchema = AgentSummarySchema.extend({
  description: z.string(),
  canDo: z.array(z.string()),
  limitations: z.array(z.string()),
  toolsUsed: z.array(z.string()),
  permissions: z.array(PermissionScopeSchema),
  dataHandling: z.object({
    retention: z.enum(["none", "30d", "indefinite"]),
    thirdPartySharing: z.boolean(),
    sharedWith: z.array(z.string()).optional(),
    usedForTraining: z.boolean(),
  }),
  defaultApprovalMode: z.enum(["ask_every_time", "ask_risky", "autonomous"]),
  runsCompleted: z.number().int().nonnegative(),
  chartPosition: z.number().int().positive().nullable(),
  versions: z.array(AgentVersionSchema),
  evalSuites: z.array(EvalSuiteSchema),
  runtimeKind: z.enum(["declarative", "code"]),
  supportUrl: z.string(),
  privacyUrl: z.string(),
  termsUrl: z.string(),
  statusUrl: z.string(),
  sourceUrl: z.string().nullable(),
  trialRunsLeft: z.number().int().nonnegative().nullable(),
  suspended: z.boolean().optional(),
  editorial: z.object({ placement: z.string(), label: z.string() }).optional(),
  media: z.object({
    screenshots: z.array(z.string()).optional(),
    video: z.string().nullable().optional(),
  }).optional(),
});
export type AgentDetail = z.infer<typeof AgentDetailSchema>;

/**
 * True when a manifest declares local execution (P2 C-3). Absent
 * `runtimeLocations` means cloud-only. Purely derived from the public
 * publisher declaration — it grants nothing; enforcement is the
 * Local Kernel (L2).
 */
export function manifestRunsLocally(
  manifest: { runtimeLocations?: readonly RuntimeLocation[] | null } | null | undefined,
): boolean {
  return manifest?.runtimeLocations?.includes("local") ?? false;
}

export const TeamMemberSchema = z.object({
  agentSlug: z.string(),
  role: z.string(),
});
export const TeamEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  handoff: z.string(),
});
export const TeamSchema = z.object({
  id: IdSchema,
  slug: z.string(),
  name: z.string(),
  summary: z.string(),
  members: z.array(TeamMemberSchema),
  edges: z.array(TeamEdgeSchema),
  costPerRunMinor: z.number().int().nonnegative(),
  rating: z.number().nullable(),
  ratingCount: z.number().int().nonnegative(),
  waitlist: z.boolean().optional(),
});
export type Team = z.infer<typeof TeamSchema>;

export const ToolTypeSchema = z.enum([
  "integration",
  "skill",
  "connector",
  "browser",
  "runtime",
  "knowledge",
]);
export type ToolType = z.infer<typeof ToolTypeSchema>;

export const ToolSchema = z.object({
  id: IdSchema,
  slug: z.string(),
  name: z.string(),
  type: ToolTypeSchema,
  tagline: z.string(),
  description: z.string(),
  scopes: z.array(z.string()),
  usedByCount: z.number().int().nonnegative(),
  connectionState: z.enum(["disconnected", "connected", "expired", "revoked"]).nullable(),
  setupSteps: z.array(z.string()).optional(),
});
export type Tool = z.infer<typeof ToolSchema>;

export const StorySchema = z.object({
  id: IdSchema,
  slug: z.string(),
  kind: z.enum(["agent_of_the_day", "guide", "collection", "spotlight", "story"]),
  label: z.string(),
  title: z.string(),
  subtitle: z.string(),
  hue: z.number(),
  body: z.array(z.string()).optional(),
  pullQuote: z.string().optional(),
  agentSlugs: z.array(z.string()).optional(),
  publishedAt: z.string(),
});
export type Story = z.infer<typeof StorySchema>;

export const ReviewSchema = z.object({
  id: IdSchema,
  agentSlug: z.string(),
  authorName: z.string(),
  authorInitials: z.string(),
  stars: z.number().int().min(1).max(5),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()),
  verifiedRun: z.boolean(),
  helpfulCount: z.number().int().nonnegative(),
  votedHelpful: z.boolean(),
  createdAt: z.string(),
  publisherResponse: z.string().nullable().optional(),
});
export type Review = z.infer<typeof ReviewSchema>;

export const RunStatusSchema = z.enum([
  "queued",
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "stopped",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("run.created"), runId: z.string(), at: z.number(), agentSlug: z.string(), task: z.string() }),
  z.object({ type: z.literal("step.started"), runId: z.string(), at: z.number(), stepId: z.string(), title: z.string(), icon: z.string() }),
  z.object({ type: z.literal("step.updated"), runId: z.string(), at: z.number(), stepId: z.string(), detail: z.string().optional() }),
  z.object({ type: z.literal("tool_call.started"), runId: z.string(), at: z.number(), stepId: z.string(), callId: z.string(), toolName: z.string(), inputPreview: z.string() }),
  z.object({ type: z.literal("tool_call.finished"), runId: z.string(), at: z.number(), stepId: z.string(), callId: z.string(), outputPreview: z.string(), durationMs: z.number(), costMinor: z.number() }),
  z.object({ type: z.literal("approval.requested"), runId: z.string(), at: z.number(), approvalId: z.string(), title: z.string(), preview: z.string(), details: z.record(z.string(), z.string()), risk: z.enum(["low", "medium", "high"]), expiresAt: z.number() }),
  z.object({ type: z.literal("approval.resolved"), runId: z.string(), at: z.number(), approvalId: z.string(), decision: z.enum(["approved", "edited", "denied"]) }),
  z.object({ type: z.literal("cost.updated"), runId: z.string(), at: z.number(), totalCostMinor: z.number(), elapsedMs: z.number() }),
  z.object({ type: z.literal("output.delta"), runId: z.string(), at: z.number(), text: z.string() }),
  z.object({ type: z.literal("run.completed"), runId: z.string(), at: z.number(), totalCostMinor: z.number(), durationMs: z.number() }),
  z.object({ type: z.literal("run.failed"), runId: z.string(), at: z.number(), code: z.string(), message: z.string() }),
  z.object({ type: z.literal("run.stopped"), runId: z.string(), at: z.number() }),
]);
export type RunEvent = z.infer<typeof RunEventSchema>;
export type RunEventType = RunEvent["type"];

export const ApprovalSchema = z.object({
  id: IdSchema,
  runId: IdSchema,
  agentSlug: z.string(),
  title: z.string(),
  preview: z.string(),
  details: z.record(z.string(), z.string()),
  risk: z.enum(["low", "medium", "high"]),
  expiresAt: z.string(),
  state: z.enum(["pending", "approved", "edited", "denied", "expired"]),
});
export type Approval = z.infer<typeof ApprovalSchema>;

export const RunSummarySchema = z.object({
  id: IdSchema,
  agentSlug: z.string(),
  agentName: z.string(),
  taskTitle: z.string(),
  status: RunStatusSchema,
  startedAt: z.string(),
  durationMs: z.number().int().nonnegative().nullable(),
  costMinor: z.number().int().nonnegative(),
});
export type RunSummary = z.infer<typeof RunSummarySchema>;

export const ScheduleSchema = z.object({
  id: IdSchema,
  agentSlug: z.string(),
  kind: z.enum(["once", "cron", "trigger"]),
  label: z.string(),
  state: z.enum(["active", "paused", "deleted"]),
  nextRunAt: z.string().nullable(),
});
export type Schedule = z.infer<typeof ScheduleSchema>;

export const InstallationSchema = z.object({
  id: IdSchema,
  agentSlug: z.string(),
  agentName: z.string(),
  version: z.string(),
  state: z.enum(["active", "paused"]),
  approvalMode: z.enum(["ask_every_time", "ask_risky", "autonomous"]).optional(),
  spendCapMinor: z.number().int().nonnegative().nullable().optional(),
  schedule: ScheduleSchema.nullable().optional(),
  updateAvailable: z.boolean().optional(),
  newScopes: z.array(z.string()).optional(),
});
export type Installation = z.infer<typeof InstallationSchema>;

export const PageSchema = <T extends z.ZodTypeAny>(item: T) =>
  z.object({
    items: z.array(item),
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
    total: z.number().int().nonnegative(),
  });

export const SearchParamsSchema = z.object({
  q: z.string().max(300),
  type: z.enum(["all", "agents", "teams", "tools", "publishers", "use_cases"]).optional(),
  category: z.string().optional(),
  pricingModel: PricingModelSchema.optional(),
  minRating: z.number().min(0).max(5).optional(),
  verified: z.boolean().optional(),
  autonomy: z.number().int().min(1).max(5).optional(),
  integration: z.string().optional(),
  modelTier: CapabilityTierSchema.optional(),
  maxCostMinor: z.number().int().nonnegative().optional(),
  maxTaskSeconds: z.number().int().nonnegative().optional(),
  sort: z.enum(["relevance", "rating", "success_rate", "newest", "cheapest"]).optional(),
  cursor: z.string().nullable().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type SearchParams = z.infer<typeof SearchParamsSchema>;

export const SearchResultSchema = z.object({
  agents: z.array(AgentSummarySchema),
  teams: z.array(TeamSchema),
  tools: z.array(ToolSchema),
  publishers: z.array(PublisherSchema),
  total: z.number().int().nonnegative(),
});
export type SearchResult = z.infer<typeof SearchResultSchema>;

export const MeSchema = z.object({
  userId: IdSchema,
  name: z.string(),
  email: z.string().email(),
  plan: z.enum(["free", "plus", "pro", "team"]),
  creditsMinor: z.number().int().nonnegative(),
  countryRegion: z.string(),
});
export type Me = z.infer<typeof MeSchema>;

export const LedgerEntrySchema = z.object({
  id: IdSchema,
  at: z.string(),
  label: z.string(),
  amountMinor: z.number().int(),
  currency: z.string(),
  kind: z.string(),
});
export type LedgerEntry = z.infer<typeof LedgerEntrySchema>;

export const InvoiceSchema = z.object({
  id: IdSchema,
  date: z.string(),
  amountMinor: z.number().int().nonnegative(),
  currency: z.string(),
  state: z.enum(["paid", "open", "void"]),
});
export type Invoice = z.infer<typeof InvoiceSchema>;

export const PaymentMethodSchema = z.object({
  id: IdSchema,
  provider: z.string(),
  brand: z.string(),
  last4: z.string(),
  expMonth: z.number().int().nullable().optional(),
  expYear: z.number().int().nullable().optional(),
  isDefault: z.boolean(),
});
export type PaymentMethod = z.infer<typeof PaymentMethodSchema>;

export const AuditEventSchema = z.object({
  id: IdSchema,
  at: z.string(),
  actor: z.string(),
  action: z.string(),
  target: z.string(),
  detail: z.string(),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const NotificationSchema = z.object({
  id: IdSchema,
  title: z.string(),
  body: z.string(),
  at: z.string(),
  read: z.boolean(),
  runId: z.string().nullable().optional(),
});
export type NotificationItem = z.infer<typeof NotificationSchema>;

export const ChartKindSchema = z.enum([
  "free",
  "paid",
  "trending",
  "success_rate",
  "fastest",
  "cheapest",
]);
export type ChartKind = z.infer<typeof ChartKindSchema>;

export const RankedAgentSchema = AgentSummarySchema.extend({
  rank: z.number().int().positive(),
  rankDelta: z.number().int(),
});
export type RankedAgent = z.infer<typeof RankedAgentSchema>;

export const SubscriptionSchema = z.object({
  id: IdSchema,
  planId: z.string(),
  planName: z.string(),
  priceMinor: z.number().int().nonnegative(),
  currency: z.string(),
  state: z.enum(["active", "cancelled", "expired"]),
  renewsAt: z.string().nullable(),
  cancelAt: z.string().nullable(),
});
export type Subscription = z.infer<typeof SubscriptionSchema>;

/* ------------------------------------------------------------------ */
/* Developer Portal vocabulary (ADR-0008) + governed ledger account
   registry (ADR-0009). Inlined into this single-file package so Next
   webpack resolution matches the existing pattern (no subpath module
   to resolve). Source docs: docs/portal/03-data-model.md, 04-dev-api.md,
   05-release-pipeline.md. */
/* ------------------------------------------------------------------ */

/**
 * Canonical Developer Portal vocabulary (ADR-0008) and governed ledger
 * account-key registry (ADR-0009) for /dev/v1.
 *
 * Single source of truth: `docs/portal/03-data-model.md` §2/§3/§4/§7,
 * `docs/portal/04-dev-api.md` §1/§2, `docs/portal/05-release-pipeline.md`
 * §3/§4, `docs/adr/ADR-0008-canonical-portal-vocabulary.md`, and
 * `docs/adr/ADR-0009-ledger-sign-and-accounts.md`. Do not fork these
 * enums in consumers; import from here (re-exported by `./index.ts`).
 */

/* ------------------------------------------------------------------ */
/* Release lifecycle (ADR-0008 §1; 03-data-model §4; 05 §3–§4)         */
/* ------------------------------------------------------------------ */

export const RELEASE_STATES = [
  "draft",
  "submitted",
  "validating",
  "scanning",
  "evaluating",
  "in_review",
  "approved",
  "changes_requested",
  "rejected",
  "scheduled",
  "rolling_out",
  "live",
  "withdrawn",
  "superseded",
  "rolled_back",
  "suspended",
  "revoked",
  "removed",
] as const;
export const ReleaseStateSchema = z.enum(RELEASE_STATES);
export type ReleaseState = z.infer<typeof ReleaseStateSchema>;

/**
 * Terminal-for-that-version subset (05 §3.3): `removed` has no exit;
 * `revoked` has the sole T34 appeal-restoration exit to `revoked_from`;
 * `rejected` has the sole T21 appeal-overturn exit to `in_review`;
 * `rolled_back` has no exit for the rolled-back version itself.
 * `superseded` is deliberately NOT terminal (sole exit: T35 rollback
 * reactivation, atomically with T28).
 */
export const RELEASE_TERMINAL_STATES = [
  "removed",
  "revoked",
  "rejected",
  "rolled_back",
] as const satisfies readonly ReleaseState[];
export const ReleaseTerminalStateSchema = z.enum(RELEASE_TERMINAL_STATES);
export type ReleaseTerminalState = z.infer<typeof ReleaseTerminalStateSchema>;

/* ------------------------------------------------------------------ */
/* Run source (ADR-0008 §2)                                            */
/* ------------------------------------------------------------------ */

export const RUN_SOURCES = [
  "production",
  "developer_test",
  "preview",
  "eval",
  "reviewer",
] as const;
export const RunSourceSchema = z.enum(RUN_SOURCES);
export type RunSource = z.infer<typeof RunSourceSchema>;

/* ------------------------------------------------------------------ */
/* API token scopes + expiry (ADR-0008 §3; 04-dev-api §2)              */
/* ------------------------------------------------------------------ */

export const TOKEN_SCOPES = [
  "agents:read",
  "agents:write",
  "releases:submit",
  "analytics:read",
  "finance:read",
  "support:write",
  "webhooks:manage",
  "audit:read",
  "runs:execute",
] as const;
export const TokenScopeSchema = z.enum(TOKEN_SCOPES);
export type TokenScope = z.infer<typeof TokenScopeSchema>;

/** Human token default expiry: 90 days, in milliseconds. */
export const TOKEN_EXPIRY_DEFAULT_MS = 90 * 24 * 60 * 60 * 1000;
/** Human token maximum expiry: 365 days, in milliseconds. */
export const TOKEN_EXPIRY_MAX_MS = 365 * 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Roles (ADR-0008 §5; 03-data-model §2)                               */
/* ------------------------------------------------------------------ */

export const ORG_ROLES = [
  "owner",
  "admin",
  "developer",
  "analyst",
  "support",
  "billing",
  "readonly",
] as const;
export const OrgRoleSchema = z.enum(ORG_ROLES);
export type OrgRole = z.infer<typeof OrgRoleSchema>;

/** Organization-member role; reuses the canonical org-role enum. */
export const MemberRoleSchema = OrgRoleSchema;
export type MemberRole = OrgRole;

export const INTERNAL_ROLES = [
  "reviewer",
  "senior_reviewer",
  "trust_safety_admin",
  "editor",
] as const;
export const InternalRoleSchema = z.enum(INTERNAL_ROLES);
export type InternalRole = z.infer<typeof InternalRoleSchema>;

/* ------------------------------------------------------------------ */
/* Verification + organization status (ADR-0008 §6; 03-data-model §2)  */
/* ------------------------------------------------------------------ */

export const VERIFICATION_STATES = [
  "unverified",
  "pending",
  "verified",
  "rejected",
  "revoked",
  "suspended",
] as const;
export const VerificationStateSchema = z.enum(VERIFICATION_STATES);
export type VerificationState = z.infer<typeof VerificationStateSchema>;

export const ORG_STATUSES = ["active", "closed"] as const;
export const OrgStatusSchema = z.enum(ORG_STATUSES);
export type OrgStatus = z.infer<typeof OrgStatusSchema>;

/* ------------------------------------------------------------------ */
/* Listing kinds (03-data-model §3)                                    */
/* ------------------------------------------------------------------ */

export const LISTING_KINDS = ["agent", "tool", "team"] as const;
export const ListingKindSchema = z.enum(LISTING_KINDS);
export type ListingKind = z.infer<typeof ListingKindSchema>;

/* ------------------------------------------------------------------ */
/* Agreement kinds (03-data-model §2, agreements)                      */
/* ------------------------------------------------------------------ */

export const AGREEMENT_KINDS = [
  "publisher_agreement",
  "monetization_addendum",
  "data_processing_addendum",
] as const;
export const AgreementKindSchema = z.enum(AGREEMENT_KINDS);
export type AgreementKind = z.infer<typeof AgreementKindSchema>;

/* ------------------------------------------------------------------ */
/* Ledger account-key registry (ADR-0009 §2; 03-data-model §7)         */
/* Stored signs are debit-positive; uniqueness is (account_key,        */
/* currency). No other account strings may be posted.                  */
/* ------------------------------------------------------------------ */

/** Any governed ledger account key (static or templated). */
export type LedgerAccountKey = string;

/** Platform-scoped static account keys (no templated suffix). */
export const PLATFORM_FEE_REVENUE_ACCOUNT_KEY = "platform_fee_revenue";
export const COGS_PASS_THROUGH_ACCOUNT_KEY = "cogs_pass_through";

export const LEDGER_ACCOUNT_KEYS = [
  PLATFORM_FEE_REVENUE_ACCOUNT_KEY,
  COGS_PASS_THROUGH_ACCOUNT_KEY,
] as const;
export type LedgerStaticAccountKey =
  (typeof LEDGER_ACCOUNT_KEYS)[number];

export function publisherPayableKey(orgId: string): LedgerAccountKey {
  return `publisher_payable:${orgId}`;
}

export function publisherReserveKey(orgId: string): LedgerAccountKey {
  return `publisher_reserve:${orgId}`;
}

export function trialSubsidyKey(orgId: string): LedgerAccountKey {
  return `trial_subsidy:${orgId}`;
}

export function devTestAllowanceKey(orgId: string): LedgerAccountKey {
  return `devtest_allowance:${orgId}`;
}

export function statementPayableKey(
  orgId: string,
  period: string,
): LedgerAccountKey {
  return `statement_payable:${orgId}:${period}`;
}

export function consumerFundsKey(workspaceId: string): LedgerAccountKey {
  return `consumer_funds:${workspaceId}`;
}

/** All governed builders, including the two platform static keys. */
export const ACCOUNT_KEY_BUILDERS = {
  platformFeeRevenue: (): LedgerAccountKey =>
    PLATFORM_FEE_REVENUE_ACCOUNT_KEY,
  cogsPassThrough: (): LedgerAccountKey => COGS_PASS_THROUGH_ACCOUNT_KEY,
  publisherPayable: publisherPayableKey,
  publisherReserve: publisherReserveKey,
  trialSubsidy: trialSubsidyKey,
  devTestAllowance: devTestAllowanceKey,
  statementPayable: statementPayableKey,
  consumerFunds: consumerFundsKey,
} as const;

/* ------------------------------------------------------------------ */
/* Problem details (RFC 9457 subset; 04-dev-api §1)                    */
/* ------------------------------------------------------------------ */

export const ProblemFieldSchema = z.object({
  path: z.string().min(1),
  message: z.string().min(1),
});
export type ProblemField = z.infer<typeof ProblemFieldSchema>;

export const ProblemDetailsSchema = z.object({
  type: z.string().min(1).optional(),
  title: z.string().min(1),
  status: z.number().int().min(100).max(599),
  detail: z.string().min(1),
  code: z.string().min(1),
  docsUrl: z.string().min(1).optional(),
  fields: z.array(ProblemFieldSchema).optional(),
});
export type ProblemDetails = z.infer<typeof ProblemDetailsSchema>;

/** Alias matching the OpenAPI `Problem` component name. */
export const ProblemSchema = ProblemDetailsSchema;
export type Problem = ProblemDetails;

/* ------------------------------------------------------------------ */
/* Minimal portal entities (03-data-model §2/§3/§4)                    */
/* Kept deliberately small for D0; enums/problem/accounts above are    */
/* the canonical core. Not-NULL fields from the data model are         */
/* required; everything not listed here is out of scope for D0.        */
/* ------------------------------------------------------------------ */

const PortalIdSchema = z.string().min(1);

export const OrganizationSchema = z.object({
  id: PortalIdSchema,
  slug: z.string().regex(/^[a-z0-9-]{2,60}$/),
  name: z.string().min(1),
  country: z.string().length(2),
  // 03-data-model §2 defines no closed organization `type` vocabulary
  // (the `organizations` table has no type column); kept as a non-empty
  // string until/unless an ADR canonicalizes org types. Do not add
  // values here without one.
  type: z.string().min(1),
  status: OrgStatusSchema,
  verificationState: VerificationStateSchema,
});
export type Organization = z.infer<typeof OrganizationSchema>;

export const OrganizationMemberSchema = z.object({
  id: PortalIdSchema,
  organizationId: PortalIdSchema,
  userId: PortalIdSchema,
  role: OrgRoleSchema,
});
export type OrganizationMember = z.infer<typeof OrganizationMemberSchema>;

export const AgreementSchema = z.object({
  id: PortalIdSchema,
  kind: AgreementKindSchema,
  version: z.string().min(1),
});
export type Agreement = z.infer<typeof AgreementSchema>;

export const ListingSchema = z.object({
  id: PortalIdSchema,
  organizationId: PortalIdSchema,
  kind: ListingKindSchema,
});
export type Listing = z.infer<typeof ListingSchema>;

export const ReleaseSchema = z.object({
  id: PortalIdSchema,
  listingId: PortalIdSchema,
  organizationId: PortalIdSchema,
  semver: z.string().min(1),
  state: ReleaseStateSchema,
});
export type Release = z.infer<typeof ReleaseSchema>;
