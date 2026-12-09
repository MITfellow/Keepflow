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
  media: z.object({
    screenshots: z.array(z.string()).optional(),
    video: z.string().nullable().optional(),
  }).optional(),
});
export type AgentDetail = z.infer<typeof AgentDetailSchema>;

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
