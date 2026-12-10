/**
 * Developer Portal finance API client (D9, contract-first).
 *
 * Base URL: NEXT_PUBLIC_DEV_API_BASE_URL ?? "http://127.0.0.1:8080" (via
 * devApiRequest in ./devApi). All paths are
 * /dev/v1/organizations/:orgId/finance/... paths. Money amounts travel as
 * integer minor units and are formatted for display only — never recomputed.
 *
 * Response normalization is tolerant of the documented envelope variants
 * (bare item vs { item } wrapper vs bare array for lists) so a mismatched
 * backend build still renders instead of crashing; unknown fields are
 * preserved opaquely on the typed items.
 */

import { asRecord, devApiRequest } from "./devApi";

function seg(value: string): string {
  return encodeURIComponent(value);
}

function financeBase(orgId: string): string {
  return `/dev/v1/organizations/${seg(orgId)}/finance`;
}

function normalizeItems<T>(result: unknown): T[] {
  if (Array.isArray(result)) {
    return result as T[];
  }
  const items = asRecord(result)["items"];
  return Array.isArray(items) ? (items as T[]) : [];
}

/** Unwrap a `{ statement }` / `{ payout }` / `{ hold }` envelope if present. */
function unwrapItem<T>(result: unknown, key: string): T {
  const record = asRecord(result);
  const nested = record[key];
  if (nested !== null && typeof nested === "object" && !Array.isArray(nested)) {
    return nested as T;
  }
  return result as T;
}

/* ---- Money formatting (display only; minor units stay integer on the wire) ---- */

/**
 * Format integer minor units as major units with Intl currency formatting.
 * Falls back to a plain divide-by-100 rendering when the currency code is
 * missing or Intl rejects it — the amount is never silently altered.
 */
export function formatMoneyMinor(
  amountMinor: number | null | undefined,
  currency?: string | null,
): string {
  if (typeof amountMinor !== "number" || !Number.isFinite(amountMinor)) {
    return "—";
  }
  const major = amountMinor / 100;
  const code = currency?.trim().toUpperCase();
  if (code && /^[A-Z]{3}$/.test(code)) {
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: code,
      }).format(major);
    } catch {
      return `${major.toFixed(2)} ${code}`;
    }
  }
  return major.toFixed(2);
}

export function formatFinanceDateTime(
  value?: string | null,
): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/* ---- Earnings ---- */

export interface EarningsPeriod {
  period: string;
  grossMinor: number;
  feeMinor: number;
  netMinor: number;
  currency?: string;
  [key: string]: unknown;
}

/** Optional per-agent breakdown; field names vary, so every key is optional. */
export interface AgentEarnings {
  slug?: string;
  agentSlug?: string;
  name?: string;
  id?: string;
  period?: string;
  currency?: string;
  grossMinor?: number;
  feeMinor?: number;
  netMinor?: number;
  [key: string]: unknown;
}

export interface EarningsResult {
  periods: EarningsPeriod[];
  currency?: string;
  agents?: AgentEarnings[];
}

export async function getFinanceEarnings(
  orgId: string,
): Promise<EarningsResult> {
  const result = await devApiRequest<unknown>(`${financeBase(orgId)}/earnings`);
  const record = asRecord(result);
  const periodsRaw = record["periods"];
  const periods = (Array.isArray(periodsRaw)
    ? (periodsRaw as EarningsPeriod[])
    : normalizeItems<EarningsPeriod>(result)) ?? [];
  const agentsRaw = record["agents"];
  const currencyRaw = record["currency"];
  return {
    periods,
    currency: typeof currencyRaw === "string" ? currencyRaw : undefined,
    agents: Array.isArray(agentsRaw)
      ? (agentsRaw as AgentEarnings[])
      : undefined,
  };
}

/* ---- Statements ---- */

export interface FinanceStatement {
  id: string;
  period: string;
  currency?: string;
  grossMinor?: number;
  feeMinor?: number;
  netMinor?: number;
  status: string;
  createdAt?: string | null;
  finalizedAt?: string | null;
  [key: string]: unknown;
}

export interface GenerateStatementResult {
  statement: FinanceStatement;
  alreadyGenerated?: boolean;
}

export async function listStatements(
  orgId: string,
): Promise<{ items: FinanceStatement[] }> {
  const result = await devApiRequest<unknown>(
    `${financeBase(orgId)}/statements`,
  );
  return { items: normalizeItems<FinanceStatement>(result) };
}

export async function generateStatement(
  orgId: string,
  period: string,
): Promise<GenerateStatementResult> {
  const result = await devApiRequest<unknown>(
    `${financeBase(orgId)}/statements`,
    { method: "POST", body: { period } },
  );
  const statement = unwrapItem<FinanceStatement>(result, "statement");
  const already = asRecord(result)["alreadyGenerated"];
  return {
    statement,
    alreadyGenerated: already === true ? true : undefined,
  };
}

export async function finalizeStatement(
  orgId: string,
  statementId: string,
): Promise<FinanceStatement> {
  const result = await devApiRequest<unknown>(
    `${financeBase(orgId)}/statements/${seg(statementId)}/finalize`,
    { method: "POST", body: {} },
  );
  return unwrapItem<FinanceStatement>(result, "statement");
}

/* ---- Payouts ---- */

export interface FinancePayout {
  id: string;
  statementId?: string;
  amountMinor?: number;
  currency?: string;
  provider?: string | null;
  providerLabel?: string | null;
  status: string;
  providerRef?: string | null;
  createdAt?: string | null;
  paidAt?: string | null;
  [key: string]: unknown;
}

export async function listPayouts(
  orgId: string,
): Promise<{ items: FinancePayout[] }> {
  const result = await devApiRequest<unknown>(`${financeBase(orgId)}/payouts`);
  return { items: normalizeItems<FinancePayout>(result) };
}

export async function createPayout(
  orgId: string,
  statementId: string,
): Promise<FinancePayout> {
  const result = await devApiRequest<unknown>(`${financeBase(orgId)}/payouts`, {
    method: "POST",
    body: { statementId },
  });
  return unwrapItem<FinancePayout>(result, "payout");
}

/* ---- Reconciliation ---- */

export interface ReconciliationResult {
  balanced: boolean;
  breaks: unknown[];
  checkedAt?: string | null;
  [key: string]: unknown;
}

export async function getReconciliation(
  orgId: string,
): Promise<ReconciliationResult> {
  const result = await devApiRequest<ReconciliationResult>(
    `${financeBase(orgId)}/reconciliation`,
  );
  return {
    ...result,
    balanced: result.balanced === true,
    breaks: Array.isArray(result.breaks) ? result.breaks : [],
  };
}

/* ---- KYB status ---- */

export interface KybStatus {
  verificationState: string;
  configured: boolean;
  provider?: string | null;
  note?: string | null;
  [key: string]: unknown;
}

export async function getKybStatus(orgId: string): Promise<KybStatus> {
  return devApiRequest<KybStatus>(`${financeBase(orgId)}/kyb-status`);
}

/* ---- Holds ---- */

export interface FinanceHold {
  id: string;
  amountMinor?: number;
  currency?: string;
  reason?: string;
  status?: string;
  active?: boolean;
  createdAt?: string | null;
  releasedAt?: string | null;
  [key: string]: unknown;
}

export async function listHolds(
  orgId: string,
): Promise<{ items: FinanceHold[] }> {
  const result = await devApiRequest<unknown>(`${financeBase(orgId)}/holds`);
  return { items: normalizeItems<FinanceHold>(result) };
}

export async function createHold(
  orgId: string,
  amountMinor: number,
  reason: string,
): Promise<FinanceHold> {
  const result = await devApiRequest<unknown>(`${financeBase(orgId)}/holds`, {
    method: "POST",
    body: { amountMinor, reason },
  });
  return unwrapItem<FinanceHold>(result, "hold");
}

export async function releaseHold(
  orgId: string,
  holdId: string,
): Promise<Record<string, unknown>> {
  return devApiRequest<Record<string, unknown>>(
    `${financeBase(orgId)}/holds/${seg(holdId)}`,
    { method: "DELETE" },
  );
}
