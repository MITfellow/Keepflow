import { createHash } from "node:crypto";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { recordAudit } from "../audit.js";
import {
  assertMember,
  assertWriteRole,
  type ListingField,
} from "../catalog/devListings.js";
import type { Db } from "../db/client.js";
import { agents, organizations, publishers, users } from "../db/schema.js";

/**
 * Developer Portal pricing service (D8): immutable per-agent price
 * versions, promo codes, and redemptions on /dev/v1.
 *
 * Tables are defined LOCALLY in this file (migration 0024) instead of
 * src/db/schema.ts: another agent owns schema.ts/index.ts right now,
 * so the coordinator folds these pgTable definitions into schema.ts
 * when wiring routes (the SQL migration already matches exactly).
 * The Db type is drizzle over the central schema; these local tables
 * query fine through it (same pattern as any out-of-schema table).
 *
 * Tenancy: every entry point resolves org membership first
 * (assertMember -> 404 for non-members/cross-org, no existence leak),
 * writes additionally require a write role, promo-code admin requires
 * owner/admin. An agent belongs to an org when its publisher row
 * carries that organization (publishers.organization_id, D2).
 *
 * Price versions are immutable rows: "current" = latest
 * effective_at <= at. A price INCREASE over the currently effective
 * plan needs >= 7 days' notice (effectiveAt at least 7 days out);
 * decreases and conversions to free are allowed immediately.
 *
 * Promo codes: only SHA-256 hashes are stored; the plaintext is
 * returned once at creation. Redemption is idempotent per workspace
 * (unique (promo_id, workspace_id) + conditional capacity increment
 * in one transaction); unknown and expired codes are the same 404.
 *
 * RLS: migration 0024 adds lax-default policies on all three tables;
 * this service deliberately does not set app.org_id — the
 * service-layer membership checks above are the boundary, as with
 * the D2 listing service.
 */

export class PricingError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: ListingField[];
  constructor(status: number, code: string, detail: string, fields?: ListingField[]) {
    super(detail);
    this.name = "PricingError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

/* ------------------------------ tables ------------------------------ */

export const pricingPlans = pgTable(
  "pricing_plans",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    model: text("model").notNull(),
    amountMinor: integer("amount_minor"),
    currency: text("currency"),
    displayText: text("display_text").notNull(),
    trialRunCount: integer("trial_run_count").notNull().default(0),
    maxCostPerRunMinor: integer("max_cost_per_run_minor"),
    effectiveAt: timestamp("effective_at", { withTimezone: true }).notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("pricing_plans_agent_effective_idx").on(table.agentId, table.effectiveAt),
    index("pricing_plans_organization_idx").on(table.organizationId),
  ],
);

export const promoCodes = pgTable(
  "promo_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    codeHash: text("code_hash").notNull(),
    kind: text("kind").notNull(), // percent_off | amount_off_minor
    value: integer("value").notNull(),
    maxRedemptions: integer("max_redemptions"),
    redeemedCount: integer("redeemed_count").notNull().default(0),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("promo_codes_organization_hash_unique").on(table.organizationId, table.codeHash),
    index("promo_codes_organization_idx").on(table.organizationId),
  ],
);

export const promoRedemptions = pgTable(
  "promo_redemptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    promoId: uuid("promo_id")
      .notNull()
      .references(() => promoCodes.id, { onDelete: "restrict" }),
    // Consumer workspace id as plain text (see migration 0024 header).
    workspaceId: text("workspace_id").notNull(),
    redeemedAt: timestamp("redeemed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("promo_redemptions_promo_workspace_unique").on(table.promoId, table.workspaceId),
    index("promo_redemptions_promo_idx").on(table.promoId),
  ],
);

export type PricingPlanRow = typeof pricingPlans.$inferSelect;
export type PromoCodeRow = typeof promoCodes.$inferSelect;
export type PromoRedemptionRow = typeof promoRedemptions.$inferSelect;

/* --------------------------- pure helpers --------------------------- */

export const PRICING_MODELS = ["free", "per_run", "subscription", "usage"] as const;
export const PROMO_KINDS = ["percent_off", "amount_off_minor"] as const;
export type PromoKind = (typeof PROMO_KINDS)[number];

const CURRENCY_RE = /^[A-Z]{3}$/;
export const PRICE_INCREASE_NOTICE_MS = 7 * 24 * 60 * 60 * 1000;

export interface PlanLike {
  model: string;
  amountMinor?: number | null;
  currency?: string | null;
  displayText?: string;
}

export interface PromoLike {
  kind: string;
  value: number;
}

export interface EffectivePrice {
  amountMinor: number;
  currency: string | null;
  model: string;
  displayText: string;
  originalAmountMinor?: number;
  promoApplied: boolean;
}

/**
 * Server-computed effective price (pure): apply a promo to a plan's
 * amount in integer minor units. percent_off rounds half-up via
 * Math.round; amount_off_minor floors at zero. A promo on a free
 * (zero/null-amount) plan applies nothing. Exported for the
 * storefront wiring in catalog/service.getAgentDetail (coordinator
 * applies the one-line override; see the wiring note in the D8
 * handoff) and for Listing Preview parity.
 */
export function computeEffectivePrice(
  plan: PlanLike,
  promo?: PromoLike | null,
): EffectivePrice {
  const base = plan.amountMinor ?? 0;
  let after = base;
  let applied = false;
  if (promo && base > 0 && Number.isFinite(promo.value) && promo.value > 0) {
    if (promo.kind === "percent_off") {
      const pct = Math.min(100, promo.value);
      after = Math.max(0, Math.round((base * (100 - pct)) / 100));
      applied = true;
    } else if (promo.kind === "amount_off_minor") {
      after = Math.max(0, base - Math.trunc(promo.value));
      applied = true;
    }
  }
  return {
    amountMinor: after,
    currency: plan.currency ?? null,
    model: plan.model,
    displayText: plan.displayText ?? "",
    ...(applied ? { originalAmountMinor: base } : {}),
    promoApplied: applied,
  };
}

export interface PlanVersionLike {
  effectiveAt: Date | string;
  createdAt?: Date | string;
  amountMinor?: number | null;
}

function toTime(v: Date | string | number): number {
  return v instanceof Date ? v.getTime() : typeof v === "number" ? v : Date.parse(v);
}

/**
 * The plan version in force at `at`: latest effective_at <= at
 * (ties broken by latest createdAt). Pure; input order irrelevant.
 */
export function effectivePriceAt<T extends PlanVersionLike>(
  plans: readonly T[],
  at: Date | string,
): T | null {
  const t = toTime(at);
  let best: T | null = null;
  let bestEff = Number.NEGATIVE_INFINITY;
  let bestCreated = Number.NEGATIVE_INFINITY;
  for (const p of plans) {
    const eff = toTime(p.effectiveAt);
    if (eff > t) continue;
    const created = p.createdAt !== undefined ? toTime(p.createdAt) : eff;
    if (eff > bestEff || (eff === bestEff && created >= bestCreated)) {
      best = p;
      bestEff = eff;
      bestCreated = created;
    }
  }
  return best;
}

/**
 * Grandfathered amount for an existing subscriber (pure).
 *
 * `planAtSubscribe` is the plan row that was effective when the
 * subscriber subscribed; `currentPlan` is the latest known plan row
 * INCLUDING future-scheduled ones. While the evaluation time is
 * before currentPlan.effectiveAt, the subscriber stays locked to
 * the subscribed amount: with the 3-argument form the evaluation
 * time is `subscribedAt`, so a plan whose effectiveAt is after the
 * subscription locks the old amount (currentPlan.effectiveAt >
 * subscribedAt). Pass `at` to evaluate later (e.g. now): once `at`
 * reaches currentPlan.effectiveAt the new amount applies.
 */
export function priceForSubscriber(
  planAtSubscribe: PlanVersionLike,
  currentPlan: PlanVersionLike,
  subscribedAt: Date | string,
  at?: Date | string,
): number | null {
  const evalAt = at !== undefined ? toTime(at) : toTime(subscribedAt);
  const curEff = toTime(currentPlan.effectiveAt);
  if (evalAt < curEff) return planAtSubscribe.amountMinor ?? null;
  return currentPlan.amountMinor ?? null;
}

/** SHA-256 hex of a promo code (trimmed); only this is ever stored. */
export function hashPromoCode(code: string): string {
  return createHash("sha256").update(code.trim()).digest("hex");
}

/* ------------------------------ helpers ------------------------------ */

function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message} ${(err as { code?: string }).code ?? ""}` : String(err);
  return msg.includes("23505") || msg.includes("unique");
}

async function findOrgAgent(
  db: Db,
  orgId: string,
  slug: string,
): Promise<{ agent: typeof agents.$inferSelect }> {
  const rows = await db.select().from(agents).where(eq(agents.slug, slug));
  const agent = rows[0];
  if (!agent || !agent.publisherId) {
    throw new PricingError(404, "not_found", "Agent not found.");
  }
  const pubRows = await db.select().from(publishers).where(eq(publishers.id, agent.publisherId));
  const publisher = pubRows[0];
  if (!publisher || publisher.organizationId !== orgId) {
    throw new PricingError(404, "not_found", "Agent not found.");
  }
  return { agent };
}

async function requireWriteMember(db: Db, orgId: string, userId: string) {
  const member = await assertMember(db, orgId, userId);
  assertWriteRole(member);
  return member;
}

async function requireOwnerAdmin(db: Db, orgId: string, userId: string) {
  const member = await assertMember(db, orgId, userId);
  if (member.role !== "owner" && member.role !== "admin") {
    throw new PricingError(
      403,
      "forbidden",
      "You need an owner or admin role to manage promo codes.",
    );
  }
  return member;
}

function parseOptionalDate(raw: Date | string | undefined, field: string, code: string): Date | undefined {
  if (raw === undefined) return undefined;
  const d = raw instanceof Date ? raw : new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new PricingError(422, "validation_failed", `${field} must be a valid date.`, [
      { path: field, issue: code, message: "must be a valid ISO date" },
    ]);
  }
  return d;
}

/**
 * Pricing coherence, mirroring catalog/validate.ts pricing rules
 * (validate.ts:150-165) with the same stable codes. Throws the
 * first violation as a 422 PricingError.
 */
export function assertPricingCoherence(plan: {
  model: string;
  amountMinor?: number | null;
  currency?: string | null;
  displayText: string;
  trialRunCount?: number;
  maxCostPerRunMinor?: number | null;
}): { amountMinor: number | null; currency: string | null } {
  if (!(PRICING_MODELS as readonly string[]).includes(plan.model)) {
    throw new PricingError(422, "validation_failed", "Pricing model is invalid.", [
      { path: "model", issue: "pricing_model_invalid", message: "must be one of free, per_run, subscription, usage" },
    ]);
  }
  const amountMinor = plan.amountMinor ?? null;
  if (amountMinor !== null && (!Number.isInteger(amountMinor) || amountMinor < 0)) {
    throw new PricingError(422, "validation_failed", "Amount must be a non-negative integer in minor units.", [
      { path: "amountMinor", issue: "pricing_amount_invalid", message: "must be an integer >= 0" },
    ]);
  }
  if (
    plan.trialRunCount !== undefined &&
    (!Number.isInteger(plan.trialRunCount) || plan.trialRunCount < 0 || plan.trialRunCount > 10)
  ) {
    throw new PricingError(422, "validation_failed", "Trial run count must be between 0 and 10.", [
      { path: "trialRunCount", issue: "pricing_trial_run_count_invalid", message: "must be an integer 0..10" },
    ]);
  }
  if (
    plan.maxCostPerRunMinor != null &&
    (!Number.isInteger(plan.maxCostPerRunMinor) || plan.maxCostPerRunMinor < 0)
  ) {
    throw new PricingError(422, "validation_failed", "Max cost per run must be a non-negative integer in minor units.", [
      { path: "maxCostPerRunMinor", issue: "pricing_max_cost_invalid", message: "must be an integer >= 0" },
    ]);
  }
  if (!plan.displayText.trim() || plan.displayText.length > 200) {
    throw new PricingError(422, "validation_failed", "Display text is required (max 200 characters).", [
      { path: "displayText", issue: "pricing_display_text_invalid", message: "must be 1..200 characters" },
    ]);
  }
  const currencyRaw = plan.currency?.trim() ?? "";
  const currency = currencyRaw.length > 0 ? currencyRaw : null;

  if (plan.model === "free" && amountMinor !== null && amountMinor > 0) {
    throw new PricingError(422, "pricing_free_with_amount", "Free agents cannot carry a price.", [
      { path: "amountMinor", issue: "pricing_free_with_amount", message: "Free agents cannot carry a price." },
    ]);
  }
  if (plan.model !== "free") {
    if (amountMinor === null) {
      throw new PricingError(422, "pricing_amount_required", `${plan.model} pricing requires amountMinor.`, [
        { path: "amountMinor", issue: "pricing_amount_required", message: `${plan.model} pricing requires amountMinor.` },
      ]);
    }
    if (currency === null) {
      throw new PricingError(422, "pricing_currency_required", `${plan.model} pricing requires a currency.`, [
        { path: "currency", issue: "pricing_currency_required", message: `${plan.model} pricing requires a currency.` },
      ]);
    }
  }
  if (currency !== null && !CURRENCY_RE.test(currency)) {
    throw new PricingError(422, "pricing_currency_invalid", "Currency is an ISO-4217 code like USD or INR.", [
      { path: "currency", issue: "pricing_currency_invalid", message: "Currency is an ISO-4217 code like USD or INR." },
    ]);
  }
  return { amountMinor, currency };
}

/* ------------------------------ plans ------------------------------ */

export interface UpsertPlanInput {
  orgId: string;
  actorId: string;
  agentSlug: string;
  plan: {
    name?: string;
    model: string;
    amountMinor?: number | null;
    currency?: string | null;
    displayText: string;
    trialRunCount?: number;
    maxCostPerRunMinor?: number | null;
    effectiveAt?: Date | string;
  };
}

/** Latest plan row with effective_at <= at (default now), or null. */
export async function currentPlan(
  db: Db,
  agentId: string,
  at?: Date | string,
): Promise<PricingPlanRow | null> {
  const instant = at !== undefined ? new Date(toTime(at)) : new Date();
  const rows = await db
    .select()
    .from(pricingPlans)
    .where(
      and(
        eq(pricingPlans.agentId, agentId),
        sql`${pricingPlans.effectiveAt} <= ${instant}`,
      ),
    )
    .orderBy(desc(pricingPlans.effectiveAt), desc(pricingPlans.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Insert a new immutable price version for an org agent.
 * Write role required; cross-org agent is 404. Price increases over
 * the currently effective plan require >= 7 days' notice.
 */
export async function upsertPlan(db: Db, input: UpsertPlanInput): Promise<PricingPlanRow> {
  await requireWriteMember(db, input.orgId, input.actorId);
  const { agent } = await findOrgAgent(db, input.orgId, input.agentSlug);

  const { amountMinor, currency } = assertPricingCoherence(input.plan);
  const now = new Date();
  const effectiveAt = parseOptionalDate(input.plan.effectiveAt, "effectiveAt", "pricing_effective_at_invalid") ?? now;

  const current = await currentPlan(db, agent.id, now);
  const newAmount = amountMinor ?? 0;
  const currentAmount = current?.amountMinor ?? 0;
  if (current && newAmount > currentAmount && effectiveAt.getTime() < now.getTime() + PRICE_INCREASE_NOTICE_MS) {
    throw new PricingError(
      422,
      "price_notice_required",
      "Price increases need at least 7 days' notice. Choose an effective date at least 7 days from now.",
      [
        {
          path: "effectiveAt",
          issue: "price_notice_required",
          message: "Price increases must be effective at least 7 days from now.",
        },
      ],
    );
  }

  const name = input.plan.name?.trim() || input.plan.displayText;
  return db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    const [row] = await txDb
      .insert(pricingPlans)
      .values({
        organizationId: input.orgId,
        agentId: agent.id,
        name,
        model: input.plan.model,
        amountMinor,
        currency,
        displayText: input.plan.displayText,
        trialRunCount: input.plan.trialRunCount ?? 0,
        maxCostPerRunMinor: input.plan.maxCostPerRunMinor ?? null,
        effectiveAt,
        createdBy: input.actorId,
      })
      .returning();
    if (!row) throw new PricingError(500, "server_error", "Could not save the price plan.");
    await recordAudit(txDb, {
      actor: input.actorId,
      action: "dev_pricing.plan_created",
      target: "pricing_plan",
      inputSummary: {
        organizationId: input.orgId,
        agentSlug: input.agentSlug,
        planId: row.id,
        model: row.model,
        amountMinor: row.amountMinor,
        currency: row.currency,
        effectiveAt: row.effectiveAt.toISOString(),
      },
      result: "ok",
    });
    return row;
  });
}

export interface ListPlansResult {
  plans: PricingPlanRow[];
  current: PricingPlanRow | null;
}

/** All price versions for an org agent (oldest effective first) + current pointer. */
export async function listPlansForAgent(
  db: Db,
  input: { orgId: string; actorId: string; agentSlug: string },
): Promise<ListPlansResult> {
  await assertMember(db, input.orgId, input.actorId);
  const { agent } = await findOrgAgent(db, input.orgId, input.agentSlug);
  const plans = await db
    .select()
    .from(pricingPlans)
    .where(eq(pricingPlans.agentId, agent.id))
    .orderBy(asc(pricingPlans.effectiveAt), asc(pricingPlans.createdAt), asc(pricingPlans.id));
  const current = (await currentPlan(db, agent.id)) ?? null;
  return { plans, current };
}

/* ------------------------------ promos ------------------------------ */

export interface CreatePromoInput {
  orgId: string;
  actorId: string;
  code: string;
  kind: string;
  value: number;
  maxRedemptions?: number | null;
  expiresAt?: Date | string;
}

export interface CreatedPromo {
  promo: PromoCodeRow;
  /** Plaintext code, shown once at creation; only its hash is stored. */
  code: string;
}

/** Create a promo code (owner/admin). The plaintext is returned once. */
export async function createPromo(db: Db, input: CreatePromoInput): Promise<CreatedPromo> {
  await requireOwnerAdmin(db, input.orgId, input.actorId);

  const code = input.code.trim();
  if (code.length < 4 || code.length > 64) {
    throw new PricingError(422, "validation_failed", "Promo code must be 4–64 characters.", [
      { path: "code", issue: "promo_code_invalid", message: "must be 4..64 characters" },
    ]);
  }
  if (!(PROMO_KINDS as readonly string[]).includes(input.kind)) {
    throw new PricingError(422, "validation_failed", "Promo kind is invalid.", [
      { path: "kind", issue: "promo_kind_invalid", message: "must be percent_off or amount_off_minor" },
    ]);
  }
  if (!Number.isInteger(input.value) || input.value < 1 || (input.kind === "percent_off" && input.value > 100)) {
    throw new PricingError(
      422,
      "promo_value_invalid",
      input.kind === "percent_off"
        ? "Percent-off value must be an integer between 1 and 100."
        : "Promo value must be a positive integer (minor units).",
      [{ path: "value", issue: "promo_value_invalid", message: "must be a positive integer" }],
    );
  }
  if (
    input.maxRedemptions != null &&
    (!Number.isInteger(input.maxRedemptions) || input.maxRedemptions < 1)
  ) {
    throw new PricingError(422, "validation_failed", "Max redemptions must be a positive integer.", [
      { path: "maxRedemptions", issue: "promo_max_redemptions_invalid", message: "must be an integer >= 1" },
    ]);
  }
  const expiresAt = parseOptionalDate(input.expiresAt, "expiresAt", "promo_expires_at_invalid") ?? null;
  const codeHash = hashPromoCode(code);

  const existing = await db
    .select({ id: promoCodes.id })
    .from(promoCodes)
    .where(and(eq(promoCodes.organizationId, input.orgId), eq(promoCodes.codeHash, codeHash)));
  if (existing[0]) {
    throw new PricingError(409, "promo_code_exists", "That promo code already exists for this organization.");
  }

  let row: PromoCodeRow | undefined;
  try {
    [row] = await db
      .insert(promoCodes)
      .values({
        organizationId: input.orgId,
        codeHash,
        kind: input.kind,
        value: input.value,
        maxRedemptions: input.maxRedemptions ?? null,
        redeemedCount: 0,
        expiresAt,
        createdBy: input.actorId,
      })
      .returning();
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new PricingError(409, "promo_code_exists", "That promo code already exists for this organization.");
    }
    throw err;
  }
  if (!row) throw new PricingError(500, "server_error", "Could not create the promo code.");

  await recordAudit(db, {
    actor: input.actorId,
    action: "dev_pricing.promo_created",
    target: "pricing_promo",
    inputSummary: {
      organizationId: input.orgId,
      promoId: row.id,
      kind: row.kind,
      value: row.value,
      maxRedemptions: row.maxRedemptions,
    },
    result: "ok",
  });
  return { promo: row, code };
}

/** List an org's promo codes (owner/admin); never includes hash or plaintext. */
export async function listPromos(
  db: Db,
  input: { orgId: string; actorId: string },
): Promise<PromoCodeRow[]> {
  await requireOwnerAdmin(db, input.orgId, input.actorId);
  return db
    .select()
    .from(promoCodes)
    .where(eq(promoCodes.organizationId, input.orgId))
    .orderBy(asc(promoCodes.createdAt), asc(promoCodes.id));
}

export interface RedeemPromoInput {
  orgId: string;
  actorId: string;
  code: string;
  workspaceId: string;
  /** Optional base amount (minor units) the promo is applied to. */
  baseAmountMinor?: number;
}

export interface RedeemPromoResult {
  applied: true;
  alreadyRedeemed: boolean;
  promoId: string;
  kind: string;
  value: number;
  /** Present only when baseAmountMinor was supplied. */
  amountMinorAfter?: number;
}

function isExpired(promo: PromoCodeRow, now = new Date()): boolean {
  return promo.expiresAt !== null && promo.expiresAt.getTime() <= now.getTime();
}

function amountAfter(promo: PromoCodeRow, baseAmountMinor?: number): number | undefined {
  if (baseAmountMinor === undefined) return undefined;
  return computeEffectivePrice(
    { model: baseAmountMinor > 0 ? "per_run" : "free", amountMinor: baseAmountMinor, currency: null, displayText: "" },
    promo,
  ).amountMinor;
}

/**
 * Redeem a promo code for a consumer workspace (write role).
 * Unknown and expired codes are the same 404 (no existence leak);
 * exhausted codes are 409 promo_exhausted. Redemption is
 * idempotent per workspace: replaying returns the same result with
 * alreadyRedeemed: true and never double-counts.
 */
export async function redeemPromo(db: Db, input: RedeemPromoInput): Promise<RedeemPromoResult> {
  await requireWriteMember(db, input.orgId, input.actorId);

  const workspaceId = input.workspaceId.trim();
  if (!workspaceId) {
    throw new PricingError(422, "validation_failed", "Workspace id is required.", [
      { path: "workspaceId", issue: "workspace_id_required", message: "must not be empty" },
    ]);
  }
  if (
    input.baseAmountMinor !== undefined &&
    (!Number.isInteger(input.baseAmountMinor) || input.baseAmountMinor < 0)
  ) {
    throw new PricingError(422, "validation_failed", "Base amount must be a non-negative integer in minor units.", [
      { path: "baseAmountMinor", issue: "promo_amount_invalid", message: "must be an integer >= 0" },
    ]);
  }

  const code = input.code.trim();
  const invalid = (): PricingError => new PricingError(404, "promo_invalid", "Promo code is not valid.");
  if (!code) throw invalid();

  const found = await db
    .select()
    .from(promoCodes)
    .where(and(eq(promoCodes.organizationId, input.orgId), eq(promoCodes.codeHash, hashPromoCode(code))));
  const promo = found[0];
  if (!promo || isExpired(promo)) throw invalid();

  try {
    return await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;

      const existingRows = await txDb
        .select()
        .from(promoRedemptions)
        .where(and(eq(promoRedemptions.promoId, promo.id), eq(promoRedemptions.workspaceId, workspaceId)));
      const existing = existingRows[0];
      if (existing) {
        return {
          applied: true as const,
          alreadyRedeemed: true,
          promoId: promo.id,
          kind: promo.kind,
          value: promo.value,
          ...(amountAfter(promo, input.baseAmountMinor) !== undefined
            ? { amountMinorAfter: amountAfter(promo, input.baseAmountMinor) }
            : {}),
        };
      }

      const freshRows = await txDb.select().from(promoCodes).where(eq(promoCodes.id, promo.id));
      const fresh = freshRows[0];
      if (!fresh || isExpired(fresh)) throw invalid();

      const updatedRows = await txDb
        .update(promoCodes)
        .set({ redeemedCount: sql`${promoCodes.redeemedCount} + 1` })
        .where(
          and(
            eq(promoCodes.id, fresh.id),
            sql`${promoCodes.maxRedemptions} IS NULL OR ${promoCodes.redeemedCount} < ${promoCodes.maxRedemptions}`,
          ),
        )
        .returning();
      const updated = updatedRows[0];
      if (!updated) {
        // Capacity lost (or a concurrent same-workspace redemption
        // won the race): distinguish replay from exhaustion.
        const replayRows = await txDb
          .select()
          .from(promoRedemptions)
          .where(and(eq(promoRedemptions.promoId, promo.id), eq(promoRedemptions.workspaceId, workspaceId)));
        if (replayRows[0]) {
          return {
            applied: true as const,
            alreadyRedeemed: true,
            promoId: promo.id,
            kind: promo.kind,
            value: promo.value,
            ...(amountAfter(promo, input.baseAmountMinor) !== undefined
              ? { amountMinorAfter: amountAfter(promo, input.baseAmountMinor) }
              : {}),
          };
        }
        throw new PricingError(409, "promo_exhausted", "This promo code has reached its redemption limit.");
      }

      await txDb.insert(promoRedemptions).values({ promoId: updated.id, workspaceId });
      await recordAudit(txDb, {
        actor: input.actorId,
        action: "dev_pricing.promo_redeemed",
        target: "pricing_promo",
        inputSummary: { organizationId: input.orgId, promoId: updated.id, workspaceId },
        result: "ok",
      });
      return {
        applied: true as const,
        alreadyRedeemed: false,
        promoId: updated.id,
        kind: updated.kind,
        value: updated.value,
        ...(amountAfter(updated, input.baseAmountMinor) !== undefined
          ? { amountMinorAfter: amountAfter(updated, input.baseAmountMinor) }
          : {}),
      };
    });
  } catch (err) {
    if (err instanceof PricingError) throw err;
    if (isUniqueViolation(err)) {
      // A concurrent redemption for the same workspace won; the
      // losing transaction rolled back its increment, so this is a
      // clean idempotent replay.
      const replayRows = await db
        .select()
        .from(promoRedemptions)
        .where(and(eq(promoRedemptions.promoId, promo.id), eq(promoRedemptions.workspaceId, workspaceId)));
      if (replayRows[0]) {
        return {
          applied: true,
          alreadyRedeemed: true,
          promoId: promo.id,
          kind: promo.kind,
          value: promo.value,
          ...(amountAfter(promo, input.baseAmountMinor) !== undefined
            ? { amountMinorAfter: amountAfter(promo, input.baseAmountMinor) }
            : {}),
        };
      }
    }
    throw err;
  }
}
