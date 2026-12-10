import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, gte, isNull, lt, or } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { recordAudit } from "../audit.js";
import { ListingError, type ListingField } from "../catalog/devListings.js";
import type { Db } from "../db/client.js";
import {
  agents,
  ledgerEntries,
  organizations,
  publishers,
  runs,
  users,
} from "../db/schema.js";
import { getMembership } from "../orgs/service.js";

/**
 * Developer Portal finance service (D9): publisher payable computed
 * from completed production runs, monthly statements, test-mode
 * payouts, KYB gating, fraud holds, and reconciliation on /dev/v1.
 *
 * Tables are defined LOCALLY in this file (migration 0028) instead of
 * src/db/schema.ts: another agent owns schema.ts/index.ts right now,
 * so the coordinator folds these pgTable definitions into schema.ts
 * when wiring routes (the SQL migration already matches exactly).
 * The Db type is drizzle over the central schema; these local tables
 * query fine through it (same pattern as pricing/pricing.ts, D8).
 *
 * Tenancy: every entry point resolves org membership first
 * (getMembership -> 404 for non-members/cross-org, no existence leak).
 * Statement/payout mutations require owner/admin/billing; hold
 * create/release requires owner/admin. KYB: organizations.
 * verificationState must be exactly "verified" (enum: unverified |
 * pending | verified | rejected | revoked | suspended) before any
 * payout; amounts are still computed and shown while blocked.
 *
 * Payable derivation (honest basis): gross is the sum of
 * runs.cost_minor over COMPLETED runs with source "production" (or
 * NULL, pre-D4 rows) whose agent belongs to the organization
 * (agents.publisher_id -> publishers.organization_id) and whose
 * finished_at falls in the period month (UTC). This is run-cost
 * revenue attribution, NOT a ledger capture sum: the M8 ledger
 * (billing/ledger.ts) is workspace-scoped credits/revenue/clearing
 * and carries no per-publisher-org attribution, and postTransaction
 * cannot post org payable accounts (ADR-0009's governed registry
 * account keys such as publisher_payable:<orgId> are not implemented
 * by postTransaction — its LedgerAccount union is exactly
 * "credits" | "revenue" | "clearing" and every post needs a
 * workspaceId). Per ADR-0009's freeze note, no org-account posting
 * templates exist yet, so the test-mode payout adapter below does
 * NOT post ledger entries and does NOT settle against the real
 * ledger; it records a payout row labelled test_mode plus an audit
 * event. No string in this module claims real money moved.
 *
 * Fee math: feeMinor = round(grossMinor * PLATFORM_FEE_BPS / 10000)
 * (round-half-up for positive amounts; default 3000 bps = 30%),
 * netMinor = grossMinor - feeMinor. Per-agent breakdowns apply the
 * same split per agent; the statement-level split on the period
 * total is authoritative (per-agent fees can differ from the
 * statement fee by at most a few minor units of rounding).
 *
 * RLS: migration 0028 adds lax-default policies on all three tables;
 * this service deliberately does not set app.org_id — the
 * service-layer membership checks above are the boundary, as with
 * the D2 listing service.
 */

export class FinanceError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields?: ListingField[];
  constructor(status: number, code: string, detail: string, fields?: ListingField[]) {
    super(detail);
    this.name = "FinanceError";
    this.status = status;
    this.code = code;
    this.fields = fields;
  }
}

/* ------------------------------ tables ------------------------------ */

export const publisherStatements = pgTable(
  "publisher_statements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    period: text("period").notNull(), // YYYY-MM
    currency: text("currency").notNull().default("USD"),
    grossMinor: bigint("gross_minor", { mode: "number" }).notNull(),
    feeMinor: bigint("fee_minor", { mode: "number" }).notNull(),
    netMinor: bigint("net_minor", { mode: "number" }).notNull(),
    status: text("status").notNull().default("draft"), // draft | finalized
    document: jsonb("document").notNull().default({}),
    generatedBy: uuid("generated_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    finalizedAt: timestamp("finalized_at", { withTimezone: true }),
  },
  (table) => [
    unique("publisher_statements_org_period_currency_unique").on(
      table.organizationId,
      table.period,
      table.currency,
    ),
  ],
);

export const payouts = pgTable(
  "payouts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    statementId: uuid("statement_id")
      .notNull()
      .references(() => publisherStatements.id, { onDelete: "restrict" }),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull().default("USD"),
    provider: text("provider").notNull().default("test_mode"),
    status: text("status").notNull().default("pending"), // pending | paid | failed | held
    providerRef: text("provider_ref"),
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    paidAt: timestamp("paid_at", { withTimezone: true }),
  },
  (table) => [
    unique("payouts_statement_unique").on(table.statementId),
    index("payouts_organization_idx").on(table.organizationId),
  ],
);

export const financeHolds = pgTable(
  "finance_holds",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    reason: text("reason").notNull(),
    active: boolean("active").notNull().default(true),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
  },
  (table) => [
    index("finance_holds_organization_active_idx").on(table.organizationId, table.active),
  ],
);

export type PublisherStatementRow = typeof publisherStatements.$inferSelect;
export type PayoutRow = typeof payouts.$inferSelect;
export type FinanceHoldRow = typeof financeHolds.$inferSelect;

/* --------------------------- pure helpers --------------------------- */

export const DEFAULT_PLATFORM_FEE_BPS = 3000; // 30%
export const TEST_MODE_PAYOUT_LABEL = "Test-mode payout (no real money moved)";

export function platformFeeBps(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PLATFORM_FEE_BPS?.trim();
  if (!raw) return DEFAULT_PLATFORM_FEE_BPS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10_000) {
    return DEFAULT_PLATFORM_FEE_BPS;
  }
  return parsed;
}

export interface SplitAmounts {
  grossMinor: number;
  feeMinor: number;
  netMinor: number;
}

/** Split a gross amount into platform fee + publisher net (integer minor units). */
export function splitAmounts(grossMinor: number, feeBps: number): SplitAmounts {
  if (!Number.isInteger(grossMinor)) {
    throw new FinanceError(422, "validation_failed", "grossMinor must be an integer (minor units).");
  }
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
    throw new FinanceError(422, "validation_failed", "feeBps must be an integer between 0 and 10000.");
  }
  const feeMinor = grossMinor > 0 ? Math.round((grossMinor * feeBps) / 10_000) : 0;
  return { grossMinor, feeMinor, netMinor: grossMinor - feeMinor };
}

export function computeFeeMinor(grossMinor: number, feeBps: number): number {
  return splitAmounts(grossMinor, feeBps).feeMinor;
}

const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

export function assertValidPeriod(period: string): void {
  if (!PERIOD_RE.test(period)) {
    throw new FinanceError(422, "period_invalid", "period must be YYYY-MM with month 01-12.", [
      { path: "period", issue: "period_invalid", message: "period must be YYYY-MM with month 01-12" },
    ]);
  }
}

export function assertValidCurrency(currency: string): void {
  if (!CURRENCY_RE.test(currency)) {
    throw new FinanceError(422, "validation_failed", "currency must be a 3-letter uppercase ISO code.", [
      { path: "currency", issue: "currency_invalid", message: "currency must be 3 uppercase letters" },
    ]);
  }
}

/** UTC [start, end) bounds for a YYYY-MM period. */
export function periodBounds(period: string): { start: Date; end: Date } {
  assertValidPeriod(period);
  const match = PERIOD_RE.exec(period) as RegExpExecArray;
  const year = Number(match[1]);
  const month = Number(match[2]);
  return {
    start: new Date(Date.UTC(year, month - 1, 1)),
    end: new Date(Date.UTC(year, month, 1)),
  };
}

export function periodOf(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

/** The last `count` calendar periods (UTC) ending at `now`'s month, ascending. */
export function lastPeriods(now: Date, count: number): string[] {
  const n = Math.max(1, Math.min(24, Math.floor(count) || 1));
  const out: string[] = [];
  const base = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    const d = new Date(base);
    d.setUTCMonth(d.getUTCMonth() - i);
    out.push(periodOf(d));
  }
  return out;
}

/* --------------------------- role guards --------------------------- */

export const FINANCE_ROLES = ["owner", "admin", "billing"] as const;
export const HOLD_ROLES = ["owner", "admin"] as const;

async function requireOrgMember(
  db: Db,
  orgId: string,
  actorId: string,
): Promise<{ role: string }> {
  const member = await getMembership(db, orgId, actorId);
  if (!member) throw new FinanceError(404, "not_found", "Organization not found.");
  return member;
}

export async function assertFinanceRole(db: Db, orgId: string, actorId: string): Promise<void> {
  const member = await requireOrgMember(db, orgId, actorId);
  if (!(FINANCE_ROLES as readonly string[]).includes(member.role)) {
    throw new ListingError(
      403,
      "forbidden",
      "You need an owner, admin, or billing role to manage finance.",
    );
  }
}

async function assertHoldRole(db: Db, orgId: string, actorId: string): Promise<void> {
  const member = await requireOrgMember(db, orgId, actorId);
  if (!(HOLD_ROLES as readonly string[]).includes(member.role)) {
    throw new ListingError(403, "forbidden", "You need an owner or admin role to manage finance holds.");
  }
}

async function requireMember(db: Db, orgId: string, actorId: string): Promise<void> {
  await requireOrgMember(db, orgId, actorId);
}

function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message} ${(err as { code?: string }).code ?? ""}` : String(err);
  return msg.includes("23505") || msg.includes("unique");
}

/* --------------------------- payout provider --------------------------- */

export interface PayoutInitiation {
  statementId: string;
  organizationId: string;
  amountMinor: number;
  currency: string;
}

export interface PayoutProvider {
  id: "test_mode";
  label: string;
  initiate(payout: PayoutInitiation): Promise<{ providerRef: string; status: string }>;
}

/**
 * Test-mode payout adapter (D9). Records a provider reference and
 * reports the payout as paid WITHOUT moving real money and WITHOUT
 * posting to the M8 ledger: postTransaction is workspace-scoped
 * (credits/revenue/clearing only, workspaceId required), so there is
 * no honest org-payable posting available until ADR-0009's governed
 * posting templates land. Every artifact is labelled test_mode.
 */
export const testModePayoutProvider: PayoutProvider = {
  id: "test_mode",
  label: TEST_MODE_PAYOUT_LABEL,
  async initiate() {
    // Test-only failure simulation (D9 completion): with
    // FINANCE_TEST_FAIL_PAYOUTS=1 every initiation throws, so
    // requestPayout records a 'failed' payout row + auto-opens a
    // payout_failure dispute. Never set in production.
    if (process.env.FINANCE_TEST_FAIL_PAYOUTS === "1") {
      throw new Error(
        "Simulated payout failure (FINANCE_TEST_FAIL_PAYOUTS=1; test-mode only, no real money moved)",
      );
    }
    return { providerRef: `test_payout_${randomBytes(9).toString("hex")}`, status: "paid" };
  },
};

/** Env gate for the payout-failure simulation above (documented, test-only). */
export function payoutFailureSimulated(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FINANCE_TEST_FAIL_PAYOUTS === "1";
}

export function getPayoutProvider(): PayoutProvider {
  return testModePayoutProvider;
}

/* --------------------------- payable --------------------------- */

export interface AgentPayable extends SplitAmounts {
  agentSlug: string;
  runs: number;
}

export interface Payable {
  organizationId: string;
  period: string;
  currency: string;
  feeBps: number;
  grossMinor: number;
  feeMinor: number;
  netMinor: number;
  holdsMinor: number;
  netAvailableMinor: number;
  verificationState: string;
  status: "payable" | "kyb_pending";
  perAgent: AgentPayable[];
}

async function activeHoldsMinor(db: Db, orgId: string): Promise<number> {
  const rows = await db
    .select({ amountMinor: financeHolds.amountMinor })
    .from(financeHolds)
    .where(and(eq(financeHolds.organizationId, orgId), eq(financeHolds.active, true)));
  return rows.reduce((a, h) => a + h.amountMinor, 0);
}

async function loadOrgVerificationState(db: Db, orgId: string): Promise<string> {
  const rows = await db
    .select({ verificationState: organizations.verificationState })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  const org = rows[0];
  if (!org) throw new FinanceError(404, "not_found", "Organization not found.");
  return org.verificationState;
}

/**
 * Compute what an organization would be paid for one period from
 * completed production runs (see module header for the basis).
 * Amounts are always computed; when the organization is not KYB
 * verified the payable is reported as "kyb_pending" and payouts are
 * blocked. Active finance holds are summed and deducted from the
 * available net.
 */
export async function computePayable(
  db: Db,
  orgId: string,
  period: string,
  currency = "USD",
): Promise<Payable> {
  const { start, end } = periodBounds(period);
  assertValidCurrency(currency);
  const verificationState = await loadOrgVerificationState(db, orgId);
  const feeBps = platformFeeBps();

  const rows = await db
    .select({ slug: agents.slug, costMinor: runs.costMinor })
    .from(runs)
    .innerJoin(agents, eq(runs.agentId, agents.id))
    .innerJoin(publishers, eq(agents.publisherId, publishers.id))
    .where(
      and(
        eq(publishers.organizationId, orgId),
        eq(runs.status, "completed"),
        or(eq(runs.source, "production"), isNull(runs.source)),
        gte(runs.finishedAt, start),
        lt(runs.finishedAt, end),
      ),
    );

  const bySlug = new Map<string, { grossMinor: number; runs: number }>();
  for (const r of rows) {
    const entry = bySlug.get(r.slug) ?? { grossMinor: 0, runs: 0 };
    entry.grossMinor += r.costMinor;
    entry.runs += 1;
    bySlug.set(r.slug, entry);
  }
  const perAgent: AgentPayable[] = [...bySlug.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([slug, v]) => ({ agentSlug: slug, runs: v.runs, ...splitAmounts(v.grossMinor, feeBps) }));

  const grossMinor = perAgent.reduce((a, p) => a + p.grossMinor, 0);
  const { feeMinor, netMinor } = splitAmounts(grossMinor, feeBps);
  const holdsMinor = await activeHoldsMinor(db, orgId);

  return {
    organizationId: orgId,
    period,
    currency,
    feeBps,
    grossMinor,
    feeMinor,
    netMinor,
    holdsMinor,
    netAvailableMinor: Math.max(0, netMinor - holdsMinor),
    verificationState,
    status: verificationState === "verified" ? "payable" : "kyb_pending",
    perAgent,
  };
}

/* --------------------------- statements --------------------------- */

async function findStatement(
  db: Db,
  orgId: string,
  period: string,
  currency: string,
): Promise<PublisherStatementRow | null> {
  const rows = await db
    .select()
    .from(publisherStatements)
    .where(
      and(
        eq(publisherStatements.organizationId, orgId),
        eq(publisherStatements.period, period),
        eq(publisherStatements.currency, currency),
      ),
    );
  return rows[0] ?? null;
}

export async function generateStatement(
  db: Db,
  input: { orgId: string; actorId: string; period: string; currency?: string },
): Promise<{ statement: PublisherStatementRow; alreadyGenerated: boolean }> {
  await assertFinanceRole(db, input.orgId, input.actorId);
  const currency = input.currency ?? "USD";
  assertValidPeriod(input.period);
  assertValidCurrency(currency);

  const existing = await findStatement(db, input.orgId, input.period, currency);
  if (existing) {
    if (existing.status === "finalized") {
      throw new FinanceError(409, "statement_finalized", "This statement is finalized and cannot be regenerated.");
    }
    return { statement: existing, alreadyGenerated: true };
  }

  const payable = await computePayable(db, input.orgId, input.period, currency);
  const document = {
    basis:
      "Completed production runs (source production/null) in the period month for this organization's agents; gross is the sum of runs.cost_minor.",
    feeBps: payable.feeBps,
    verificationStateAtGeneration: payable.verificationState,
    holdsMinorAtGeneration: payable.holdsMinor,
    perAgent: payable.perAgent,
    generatedAt: new Date().toISOString(),
    payoutProvider: { id: testModePayoutProvider.id, label: testModePayoutProvider.label },
  };

  let row: PublisherStatementRow | undefined;
  try {
    [row] = await db
      .insert(publisherStatements)
      .values({
        organizationId: input.orgId,
        period: input.period,
        currency,
        grossMinor: payable.grossMinor,
        feeMinor: payable.feeMinor,
        netMinor: payable.netMinor,
        status: "draft",
        document,
        generatedBy: input.actorId,
      })
      .returning();
  } catch (err) {
    if (isUniqueViolation(err)) {
      const raced = await findStatement(db, input.orgId, input.period, currency);
      if (raced) {
        if (raced.status === "finalized") {
          throw new FinanceError(409, "statement_finalized", "This statement is finalized and cannot be regenerated.");
        }
        return { statement: raced, alreadyGenerated: true };
      }
    }
    throw err;
  }
  if (!row) throw new FinanceError(500, "server_error", "Could not generate the statement.");
  await recordAudit(db, {
    actor: input.actorId,
    action: "finance.statement_generated",
    target: "publisher_statement",
    inputSummary: {
      organizationId: input.orgId,
      statementId: row.id,
      period: input.period,
      currency,
      grossMinor: row.grossMinor,
      feeMinor: row.feeMinor,
      netMinor: row.netMinor,
    },
    result: "ok",
  });
  return { statement: row, alreadyGenerated: false };
}

export async function finalizeStatement(
  db: Db,
  input: { orgId: string; actorId: string; statementId: string },
): Promise<PublisherStatementRow> {
  await assertFinanceRole(db, input.orgId, input.actorId);
  const rows = await db
    .select()
    .from(publisherStatements)
    .where(
      and(
        eq(publisherStatements.id, input.statementId),
        eq(publisherStatements.organizationId, input.orgId),
      ),
    );
  const statement = rows[0];
  if (!statement) throw new FinanceError(404, "not_found", "Statement not found.");
  if (statement.status === "finalized") {
    throw new FinanceError(409, "statement_finalized", "This statement is already finalized.");
  }
  const [updated] = await db
    .update(publisherStatements)
    .set({ status: "finalized", finalizedAt: new Date() })
    .where(
      and(
        eq(publisherStatements.id, statement.id),
        eq(publisherStatements.status, "draft"),
      ),
    )
    .returning();
  if (!updated) {
    throw new FinanceError(409, "statement_finalized", "This statement is already finalized.");
  }
  await recordAudit(db, {
    actor: input.actorId,
    action: "finance.statement_finalized",
    target: "publisher_statement",
    inputSummary: {
      organizationId: input.orgId,
      statementId: updated.id,
      period: updated.period,
      netMinor: updated.netMinor,
    },
    result: "ok",
  });
  return updated;
}

export async function listStatements(
  db: Db,
  orgId: string,
  actorId: string,
): Promise<PublisherStatementRow[]> {
  await requireMember(db, orgId, actorId);
  return db
    .select()
    .from(publisherStatements)
    .where(eq(publisherStatements.organizationId, orgId))
    .orderBy(desc(publisherStatements.period), desc(publisherStatements.createdAt));
}

export async function getStatement(
  db: Db,
  orgId: string,
  actorId: string,
  statementId: string,
): Promise<PublisherStatementRow> {
  await requireMember(db, orgId, actorId);
  const rows = await db
    .select()
    .from(publisherStatements)
    .where(
      and(
        eq(publisherStatements.id, statementId),
        eq(publisherStatements.organizationId, orgId),
      ),
    );
  const statement = rows[0];
  if (!statement) throw new FinanceError(404, "not_found", "Statement not found.");
  return statement;
}

/* --------------------------- payouts --------------------------- */

export interface PayoutResult {
  payout: PayoutRow;
  alreadyExists: boolean;
}

export async function requestPayout(
  db: Db,
  input: { orgId: string; actorId: string; statementId: string },
  provider: PayoutProvider = getPayoutProvider(),
): Promise<PayoutResult> {
  await assertFinanceRole(db, input.orgId, input.actorId);
  const statement = await getStatement(db, input.orgId, input.actorId, input.statementId);

  const existingRows = await db
    .select()
    .from(payouts)
    .where(eq(payouts.statementId, statement.id));
  const existing = existingRows[0];
  if (existing) return { payout: existing, alreadyExists: true };

  if (statement.status !== "finalized") {
    throw new FinanceError(409, "statement_not_finalized", "The statement must be finalized before a payout can be requested.");
  }
  const verificationState = await loadOrgVerificationState(db, input.orgId);
  if (verificationState !== "verified") {
    throw new FinanceError(
      409,
      "kyb_not_verified",
      "This organization is not KYB verified, so payouts are blocked. The statement amounts are still shown.",
    );
  }
  if (statement.netMinor <= 0) {
    throw new FinanceError(409, "nothing_to_pay", "This statement has no payable net amount.");
  }

  const holdsMinor = await activeHoldsMinor(db, input.orgId);
  if (holdsMinor >= statement.netMinor) {
    let held: PayoutRow | undefined;
    try {
      [held] = await db
        .insert(payouts)
        .values({
          statementId: statement.id,
          organizationId: input.orgId,
          amountMinor: statement.netMinor,
          currency: statement.currency,
          provider: provider.id,
          status: "held",
          providerRef: null,
        })
        .returning();
    } catch (err) {
      if (isUniqueViolation(err)) {
        const raced = await db.select().from(payouts).where(eq(payouts.statementId, statement.id));
        if (raced[0]) return { payout: raced[0], alreadyExists: true };
      }
      throw err;
    }
    if (!held) throw new FinanceError(500, "server_error", "Could not record the held payout.");
    await recordAudit(db, {
      actor: input.actorId,
      action: "finance.payout_requested",
      target: "payout",
      inputSummary: {
        organizationId: input.orgId,
        statementId: statement.id,
        payoutId: held.id,
        amountMinor: held.amountMinor,
        currency: held.currency,
        provider: provider.id,
        holdsMinor,
      },
      result: "held",
    });
    return { payout: held, alreadyExists: false };
  }

  let initiated: Awaited<ReturnType<PayoutProvider["initiate"]>>;
  try {
    initiated = await provider.initiate({
      statementId: statement.id,
      organizationId: input.orgId,
      amountMinor: statement.netMinor,
      currency: statement.currency,
    });
  } catch (err) {
    // Provider failure (including the FINANCE_TEST_FAIL_PAYOUTS=1
    // simulation): record the payout as 'failed' with the reason and
    // auto-open a payout_failure dispute linked to statement+payout.
    // A second request returns this same row (alreadyExists) — the
    // unique-per-statement payout row is the idempotency boundary.
    const failureReason = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    let failed: PayoutRow | undefined;
    try {
      [failed] = await db
        .insert(payouts)
        .values({
          statementId: statement.id,
          organizationId: input.orgId,
          amountMinor: statement.netMinor,
          currency: statement.currency,
          provider: provider.id,
          status: "failed",
          providerRef: null,
          failureReason,
        })
        .returning();
    } catch (insertErr) {
      if (isUniqueViolation(insertErr)) {
        const raced = await db.select().from(payouts).where(eq(payouts.statementId, statement.id));
        if (raced[0]) return { payout: raced[0], alreadyExists: true };
      }
      throw insertErr;
    }
    if (!failed) throw new FinanceError(500, "server_error", "Could not record the failed payout.");
    const [dispute] = await db
      .insert(financeDisputes)
      .values({
        organizationId: input.orgId,
        statementId: statement.id,
        payoutId: failed.id,
        kind: "payout_failure",
        amountMinor: statement.netMinor,
        currency: statement.currency,
        status: "open",
        createdBy: input.actorId,
      })
      .returning();
    await recordAudit(db, {
      actor: input.actorId,
      action: "finance.payout_failed",
      target: "payout",
      inputSummary: {
        organizationId: input.orgId,
        statementId: statement.id,
        payoutId: failed.id,
        ...(dispute ? { disputeId: dispute.id } : {}),
        amountMinor: failed.amountMinor,
        currency: failed.currency,
        provider: provider.id,
        failureReason,
      },
      result: "failed",
    });
    return { payout: failed, alreadyExists: false };
  }
  let paid: PayoutRow | undefined;
  try {
    [paid] = await db
      .insert(payouts)
      .values({
        statementId: statement.id,
        organizationId: input.orgId,
        amountMinor: statement.netMinor,
        currency: statement.currency,
        provider: provider.id,
        status: initiated.status,
        providerRef: initiated.providerRef,
        paidAt: initiated.status === "paid" ? new Date() : null,
      })
      .returning();
  } catch (err) {
    if (isUniqueViolation(err)) {
      const raced = await db.select().from(payouts).where(eq(payouts.statementId, statement.id));
      if (raced[0]) return { payout: raced[0], alreadyExists: true };
    }
    throw err;
  }
  if (!paid) throw new FinanceError(500, "server_error", "Could not record the payout.");
  await recordAudit(db, {
    actor: input.actorId,
    action: "finance.payout_requested",
    target: "payout",
    inputSummary: {
      organizationId: input.orgId,
      statementId: statement.id,
      payoutId: paid.id,
      amountMinor: paid.amountMinor,
      currency: paid.currency,
      provider: provider.id,
      providerLabel: provider.label,
      providerRef: paid.providerRef,
    },
    result: paid.status,
  });
  return { payout: paid, alreadyExists: false };
}

export async function listPayouts(
  db: Db,
  orgId: string,
  actorId: string,
): Promise<PayoutRow[]> {
  await requireMember(db, orgId, actorId);
  return db
    .select()
    .from(payouts)
    .where(eq(payouts.organizationId, orgId))
    .orderBy(desc(payouts.createdAt), desc(payouts.id));
}

/* --------------------------- holds --------------------------- */

export async function createHold(
  db: Db,
  input: { orgId: string; actorId: string; amountMinor: number; reason: string },
): Promise<FinanceHoldRow> {
  await assertHoldRole(db, input.orgId, input.actorId);
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new FinanceError(422, "validation_failed", "amountMinor must be a positive integer (minor units).", [
      { path: "amountMinor", issue: "amount_invalid", message: "amountMinor must be a positive integer" },
    ]);
  }
  const reason = input.reason.trim();
  if (!reason) {
    throw new FinanceError(422, "validation_failed", "reason is required.", [
      { path: "reason", issue: "reason_required", message: "reason is required" },
    ]);
  }
  const [row] = await db
    .insert(financeHolds)
    .values({
      organizationId: input.orgId,
      amountMinor: input.amountMinor,
      reason,
      active: true,
      createdBy: input.actorId,
    })
    .returning();
  if (!row) throw new FinanceError(500, "server_error", "Could not create the hold.");
  await recordAudit(db, {
    actor: input.actorId,
    action: "finance.hold_created",
    target: "finance_hold",
    inputSummary: { organizationId: input.orgId, holdId: row.id, amountMinor: row.amountMinor, reason },
    result: "ok",
  });
  return row;
}

export async function releaseHold(
  db: Db,
  input: { orgId: string; actorId: string; holdId: string },
): Promise<{ hold: FinanceHoldRow; alreadyReleased: boolean }> {
  await assertHoldRole(db, input.orgId, input.actorId);
  const rows = await db
    .select()
    .from(financeHolds)
    .where(and(eq(financeHolds.id, input.holdId), eq(financeHolds.organizationId, input.orgId)));
  const hold = rows[0];
  if (!hold) throw new FinanceError(404, "not_found", "Hold not found.");
  if (!hold.active) return { hold, alreadyReleased: true };
  const [updated] = await db
    .update(financeHolds)
    .set({ active: false, releasedAt: new Date() })
    .where(and(eq(financeHolds.id, hold.id), eq(financeHolds.active, true)))
    .returning();
  if (!updated) {
    const again = await db.select().from(financeHolds).where(eq(financeHolds.id, hold.id));
    if (again[0]) return { hold: again[0], alreadyReleased: true };
    throw new FinanceError(404, "not_found", "Hold not found.");
  }
  await recordAudit(db, {
    actor: input.actorId,
    action: "finance.hold_released",
    target: "finance_hold",
    inputSummary: { organizationId: input.orgId, holdId: updated.id, amountMinor: updated.amountMinor },
    result: "ok",
  });
  return { hold: updated, alreadyReleased: false };
}

/** Member-readable holds list (coordinator addition for the payouts UI). */
export async function listHolds(
  db: Db,
  input: { orgId: string; actorId: string },
): Promise<FinanceHoldRow[]> {
  await requireMember(db, input.orgId, input.actorId);
  return db
    .select()
    .from(financeHolds)
    .where(eq(financeHolds.organizationId, input.orgId))
    .orderBy(desc(financeHolds.createdAt));
}

/* --------------------------- KYB status --------------------------- */

export interface KybStatus {
  verificationState: string;
  configured: boolean;
  provider: "not_configured";
  note: string;
}

/**
 * No KYB provider is configured in this deployment (no KYB env vars,
 * no provider adapter — D9 builds the honest not_configured state).
 * verificationState is set by platform review only; it is never
 * flipped by a client call here.
 */
export function kybStatus(verificationState: string): KybStatus {
  return {
    verificationState,
    configured: false,
    provider: "not_configured",
    note: "No KYB provider is configured. verificationState is set by platform review only; payouts stay blocked until it is \"verified\".",
  };
}

export async function getKybStatus(db: Db, orgId: string, actorId: string): Promise<KybStatus> {
  await requireMember(db, orgId, actorId);
  return kybStatus(await loadOrgVerificationState(db, orgId));
}

/* --------------------------- earnings --------------------------- */

export interface EarningPeriod extends SplitAmounts {
  period: string;
  payoutStatus?: string;
}

/**
 * Per-period earnings for the last N months (default 6) ending at the
 * current UTC month, derived from completed production runs exactly
 * like computePayable. Periods with no runs report zeros.
 * payoutStatus is present only when a payout row exists for that
 * period's statement.
 */
export async function listEarnings(
  db: Db,
  orgId: string,
  actorId: string,
  periods = 6,
): Promise<EarningPeriod[]> {
  await requireMember(db, orgId, actorId);
  const count = Number.isFinite(periods) ? Math.max(1, Math.min(24, Math.floor(periods))) : 6;
  const periodList = lastPeriods(new Date(), count);
  const feeBps = platformFeeBps();
  const { start } = periodBounds(periodList[0] as string);
  const { end } = periodBounds(periodList[periodList.length - 1] as string);

  const rows = await db
    .select({ finishedAt: runs.finishedAt, costMinor: runs.costMinor })
    .from(runs)
    .innerJoin(agents, eq(runs.agentId, agents.id))
    .innerJoin(publishers, eq(agents.publisherId, publishers.id))
    .where(
      and(
        eq(publishers.organizationId, orgId),
        eq(runs.status, "completed"),
        or(eq(runs.source, "production"), isNull(runs.source)),
        gte(runs.finishedAt, start),
        lt(runs.finishedAt, end),
      ),
    );

  const grossByPeriod = new Map<string, number>();
  for (const r of rows) {
    if (!r.finishedAt) continue;
    const p = periodOf(r.finishedAt);
    grossByPeriod.set(p, (grossByPeriod.get(p) ?? 0) + r.costMinor);
  }

  const statementRows = await db
    .select()
    .from(publisherStatements)
    .where(eq(publisherStatements.organizationId, orgId));
  const statementByPeriod = new Map(statementRows.map((s) => [s.period, s]));
  const statementIds = statementRows.map((s) => s.id);
  const payoutByStatement = new Map<string, PayoutRow>();
  if (statementIds.length) {
    const payoutRows = await db
      .select()
      .from(payouts)
      .where(or(...statementIds.map((id) => eq(payouts.statementId, id))));
    for (const p of payoutRows) payoutByStatement.set(p.statementId, p);
  }

  return periodList.map((period) => {
    const split = splitAmounts(grossByPeriod.get(period) ?? 0, feeBps);
    const statement = statementByPeriod.get(period);
    const payout = statement ? payoutByStatement.get(statement.id) : undefined;
    return {
      period,
      ...split,
      ...(payout ? { payoutStatus: payout.status } : {}),
    };
  });
}

/* --------------------------- reconciliation --------------------------- */

export interface FinanceReconcileReport {
  balanced: boolean;
  breaks: string[];
  checkedAt: string;
  organizationId?: string;
}

/**
 * Reconciliation over (a) the global M8 ledger_entries table — every
 * tx_id must sum to zero (the ledger is workspace-scoped, so there is
 * no org column to filter by; the check is global by construction)
 * and (b) this organization's statements vs payouts: a paid payout
 * must never exceed its statement's net, and a payout's organization
 * must match its statement's organization. When orgId is omitted,
 * check (b) runs over all organizations. Breaks are human-readable
 * strings; empty means clean.
 */
export async function reconcileFinance(
  db: Db,
  orgId?: string,
): Promise<FinanceReconcileReport> {
  const breaks: string[] = [];

  const entries = await db
    .select({ txId: ledgerEntries.txId, amountMinor: ledgerEntries.amountMinor })
    .from(ledgerEntries)
    .orderBy(asc(ledgerEntries.createdAt));
  const sumByTx = new Map<string, number>();
  for (const e of entries) sumByTx.set(e.txId, (sumByTx.get(e.txId) ?? 0) + e.amountMinor);
  for (const [txId, sum] of sumByTx) {
    if (sum !== 0) breaks.push(`ledger transaction ${txId} is unbalanced (sum ${sum} minor units)`);
  }

  const statementRows = orgId
    ? await db
        .select()
        .from(publisherStatements)
        .where(eq(publisherStatements.organizationId, orgId))
    : await db.select().from(publisherStatements);
  const statementById = new Map(statementRows.map((s) => [s.id, s]));

  const payoutRows = orgId
    ? await db.select().from(payouts).where(eq(payouts.organizationId, orgId))
    : await db.select().from(payouts);

  const paidByStatement = new Map<string, number>();
  for (const p of payoutRows) {
    const statement = statementById.get(p.statementId);
    if (!statement && orgId) {
      breaks.push(`payout ${p.id} references a statement outside organization ${orgId}`);
      continue;
    }
    if (statement && p.organizationId !== statement.organizationId) {
      breaks.push(
        `payout ${p.id} organization ${p.organizationId} does not match statement ${statement.id} organization ${statement.organizationId}`,
      );
    }
    if (p.status === "paid" && statement) {
      paidByStatement.set(p.statementId, (paidByStatement.get(p.statementId) ?? 0) + p.amountMinor);
    }
  }
  for (const [statementId, paid] of paidByStatement) {
    const statement = statementById.get(statementId);
    if (statement && paid > statement.netMinor) {
      breaks.push(
        `statement ${statementId} overpaid: paid ${paid} minor units against net ${statement.netMinor}`,
      );
    }
  }

  return {
    balanced: breaks.length === 0,
    breaks,
    checkedAt: new Date().toISOString(),
    ...(orgId ? { organizationId: orgId } : {}),
  };
}

/** Spec name for the finance reconciliation entry point. */
export const reconcile = reconcileFinance;

/* --------------------------- disputes (D9 completion) --------------------------- */

/**
 * Local table (migration 0031), same pattern as the 0028 tables
 * above: defined here instead of schema.ts, mirroring the SQL
 * exactly. statement_id / payout_id are nullable links; kinds and
 * statuses are CHECK-constrained in SQL and validated here.
 */
export const financeDisputes = pgTable(
  "finance_disputes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "restrict" }),
    statementId: uuid("statement_id").references(() => publisherStatements.id, { onDelete: "restrict" }),
    payoutId: uuid("payout_id").references(() => payouts.id, { onDelete: "restrict" }),
    kind: text("kind").notNull(), // refund | chargeback | payout_failure
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull().default("USD"),
    status: text("status").notNull().default("open"), // open | resolved | rejected
    resolutionNote: text("resolution_note").notNull().default(""),
    reversalTxId: text("reversal_tx_id"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  },
  (table) => [
    index("finance_disputes_organization_idx").on(table.organizationId),
    index("finance_disputes_organization_status_idx").on(table.organizationId, table.status),
  ],
);

export type FinanceDisputeRow = typeof financeDisputes.$inferSelect;

export const DISPUTE_KINDS = ["refund", "chargeback", "payout_failure"] as const;
export type DisputeKind = (typeof DISPUTE_KINDS)[number];
export type DisputeOutcome = "resolved" | "rejected";

/**
 * Honest test-mode reversal note (D9 completion). billing/ledger.ts
 * has NO refund/reversal function and postTransaction is
 * workspace-scoped (credits/revenue/clearing only, workspaceId
 * required — see module header), so there is no org-level ledger
 * posting path today. Resolving a refund/chargeback dispute therefore
 * records a labelled test-mode reversal reference
 * ('test_reversal_<hex>') instead of a ledger tx, and this note is
 * the default resolution_note. No real money moves.
 */
export const TEST_REVERSAL_NOTE = "Test-mode reversal recorded (no real money moved)";

function disputeValidation(problem: string, path: string, issue: string): FinanceError {
  return new FinanceError(422, "validation_failed", problem, [{ path, issue, message: problem }]);
}

export async function openDispute(
  db: Db,
  input: {
    orgId: string;
    actorId: string;
    kind: DisputeKind;
    amountMinor: number;
    currency?: string;
    statementId?: string | null;
    payoutId?: string | null;
    reason?: string;
  },
): Promise<FinanceDisputeRow> {
  await assertFinanceRole(db, input.orgId, input.actorId);
  if (!(DISPUTE_KINDS as readonly string[]).includes(input.kind)) {
    throw disputeValidation("kind must be refund, chargeback, or payout_failure.", "kind", "kind_invalid");
  }
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw disputeValidation(
      "amountMinor must be a positive integer (minor units).",
      "amountMinor",
      "amount_invalid",
    );
  }
  const currency = input.currency ?? "USD";
  assertValidCurrency(currency);
  const reason = (input.reason ?? "").trim();

  let payoutRow: PayoutRow | null = null;
  if (input.statementId) {
    const rows = await db
      .select()
      .from(publisherStatements)
      .where(
        and(
          eq(publisherStatements.id, input.statementId),
          eq(publisherStatements.organizationId, input.orgId),
        ),
      );
    if (!rows[0]) throw new FinanceError(404, "not_found", "Statement not found.");
  }
  if (input.payoutId) {
    const rows = await db
      .select()
      .from(payouts)
      .where(and(eq(payouts.id, input.payoutId), eq(payouts.organizationId, input.orgId)));
    payoutRow = rows[0] ?? null;
    if (!payoutRow) throw new FinanceError(404, "not_found", "Payout not found.");
  }
  if (payoutRow && input.statementId && payoutRow.statementId !== input.statementId) {
    throw disputeValidation(
      "payoutId does not belong to statementId.",
      "payoutId",
      "payout_statement_mismatch",
    );
  }

  const [row] = await db
    .insert(financeDisputes)
    .values({
      organizationId: input.orgId,
      statementId: input.statementId ?? null,
      payoutId: input.payoutId ?? null,
      kind: input.kind,
      amountMinor: input.amountMinor,
      currency,
      status: "open",
      createdBy: input.actorId,
    })
    .returning();
  if (!row) throw new FinanceError(500, "server_error", "Could not open the dispute.");
  await recordAudit(db, {
    actor: input.actorId,
    action: "finance.dispute_opened",
    target: "finance_dispute",
    inputSummary: {
      organizationId: input.orgId,
      disputeId: row.id,
      kind: row.kind,
      amountMinor: row.amountMinor,
      currency: row.currency,
      statementId: row.statementId,
      payoutId: row.payoutId,
      reason,
    },
    result: "ok",
  });
  return row;
}

export async function listDisputes(
  db: Db,
  orgId: string,
  actorId: string,
): Promise<FinanceDisputeRow[]> {
  await requireMember(db, orgId, actorId);
  return db
    .select()
    .from(financeDisputes)
    .where(eq(financeDisputes.organizationId, orgId))
    .orderBy(desc(financeDisputes.createdAt), desc(financeDisputes.id));
}

export async function resolveDispute(
  db: Db,
  input: { orgId: string; actorId: string; disputeId: string; outcome: DisputeOutcome; note?: string },
): Promise<FinanceDisputeRow> {
  await assertFinanceRole(db, input.orgId, input.actorId);
  if (input.outcome !== "resolved" && input.outcome !== "rejected") {
    throw disputeValidation("outcome must be resolved or rejected.", "outcome", "outcome_invalid");
  }
  const note = (input.note ?? "").trim();
  const rows = await db
    .select()
    .from(financeDisputes)
    .where(
      and(eq(financeDisputes.id, input.disputeId), eq(financeDisputes.organizationId, input.orgId)),
    );
  const dispute = rows[0];
  if (!dispute) throw new FinanceError(404, "not_found", "Dispute not found.");
  if (dispute.status !== "open") {
    throw new FinanceError(409, "dispute_closed", `This dispute is already ${dispute.status}.`);
  }

  // Test-mode reversal only (see TEST_REVERSAL_NOTE): refund/chargeback
  // resolutions record a labelled reversal reference; payout_failure
  // resolutions post no reversal. The payout row itself is never
  // mutated here — the dispute links to it, and the statement stays
  // immutable.
  const reversalTxId =
    input.outcome === "resolved" && (dispute.kind === "refund" || dispute.kind === "chargeback")
      ? `test_reversal_${randomBytes(9).toString("hex")}`
      : null;
  let resolutionNote: string;
  if (reversalTxId) {
    resolutionNote = note
      ? note.includes(TEST_REVERSAL_NOTE)
        ? note
        : `${note}. ${TEST_REVERSAL_NOTE}`
      : TEST_REVERSAL_NOTE;
  } else if (input.outcome === "rejected") {
    resolutionNote = note || "Rejected (no reversal posted).";
  } else {
    resolutionNote = note || "Resolved in test-mode (no real money moved).";
  }

  const [updated] = await db
    .update(financeDisputes)
    .set({
      status: input.outcome,
      resolutionNote,
      reversalTxId,
      resolvedAt: new Date(),
    })
    .where(and(eq(financeDisputes.id, dispute.id), eq(financeDisputes.status, "open")))
    .returning();
  if (!updated) {
    const again = await db
      .select()
      .from(financeDisputes)
      .where(eq(financeDisputes.id, dispute.id));
    if (again[0]) {
      throw new FinanceError(409, "dispute_closed", `This dispute is already ${again[0].status}.`);
    }
    throw new FinanceError(404, "not_found", "Dispute not found.");
  }
  await recordAudit(db, {
    actor: input.actorId,
    action: input.outcome === "resolved" ? "finance.dispute_resolved" : "finance.dispute_rejected",
    target: "finance_dispute",
    inputSummary: {
      organizationId: input.orgId,
      disputeId: updated.id,
      kind: updated.kind,
      amountMinor: updated.amountMinor,
      currency: updated.currency,
      statementId: updated.statementId,
      payoutId: updated.payoutId,
      reversalTxId: updated.reversalTxId,
      resolutionNote: updated.resolutionNote,
    },
    result: input.outcome,
  });
  return updated;
}
