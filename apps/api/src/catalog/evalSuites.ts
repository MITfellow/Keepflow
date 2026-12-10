import { and, desc, eq, isNull, or } from "drizzle-orm";
import { recordAudit } from "../audit.js";
import type { Db } from "../db/client.js";
import {
  agents,
  evalResults,
  evalRuns,
  evalSuites,
  publishers,
  workspaces,
} from "../db/schema.js";
import { ListingError, assertMember, assertWriteRole } from "./devListings.js";
import { getAgentDetail } from "./service.js";
import { assertPlatformSpendWithinCap, createPlaygroundRun, resolveActorWorkspace } from "./playground.js";
import { runEvalSuiteCore } from "../evals/service.js";
import { getProvider, type ModelConfig } from "../runtime/provider.js";

/**
 * Developer Portal eval suites (D5): org-owned eval suites plus the
 * platform's seeded mandatory baselines (organization_id null).
 * Suites are visible to an org when they are platform suites or owned
 * by that org; everything else 404s (no existence leak). Platform /
 * mandatory suites are immutable through this API (403). Running a
 * suite executes against the published version via the real runtime
 * (executor path) or, for submitted/draft versions, records dry-runs
 * per case through the playground recorder (recorder path).
 * Deterministic runs also write eval_results rows so the storefront
 * detail page shows platform-recorded scores instead of manifest
 * claims; flaky (real-provider) runs stay in eval_runs only.
 */

export interface SuiteCase {
  task: string;
  expectContains: string | null;
}

export interface ParsedSuiteBody {
  name?: string;
  slug?: string;
  description?: string;
  cases?: SuiteCase[];
  grader?: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const GRADERS = ["contains", "completes"] as const;
/** H-4: always-reserved platform suite slugs (DB platform rows extend this set). */
const HARDCODED_PLATFORM_SLUGS = new Set(["core-tasks-v1", "safety-baseline-v1"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validationError(path: string, message: string): ListingError {
  return new ListingError(422, "validation_failed", "The eval suite did not pass validation. Fix the fields below and try again.", [
    { path, issue: "validation_failed", message },
  ]);
}

/** Strict suite body parsing: unknown keys (incl. score fields) → 422 unknown_field. */
export function parseSuiteBody(body: unknown, mode: "create" | "patch"): ParsedSuiteBody {
  if (!isPlainObject(body)) throw validationError("body", "Request body must be a JSON object.");
  const allowed =
    mode === "create"
      ? new Set(["name", "slug", "description", "cases", "grader"])
      : new Set(["name", "description", "cases", "grader"]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw new ListingError(422, "unknown_field", `Unknown field: ${key}.`, [
        { path: key, issue: "unknown_field", message: `Unknown field: ${key}` },
      ]);
    }
  }

  const out: ParsedSuiteBody = {};

  if (body["name"] !== undefined) {
    const name = body["name"];
    if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 120) {
      throw validationError("name", "name must be 1–120 characters.");
    }
    out.name = name.trim();
  } else if (mode === "create") {
    throw validationError("name", "name is required.");
  }

  if (mode === "create" && body["slug"] !== undefined) {
    const slug = body["slug"];
    if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
      throw validationError("slug", "slug must be lowercase letters, digits, and hyphens (max 80).");
    }
    out.slug = slug;
  }

  if (body["description"] !== undefined) {
    const description = body["description"];
    if (typeof description !== "string" || description.length > 2000) {
      throw validationError("description", "description must be at most 2000 characters.");
    }
    out.description = description;
  }

  if (body["grader"] !== undefined) {
    const grader = body["grader"];
    if (typeof grader !== "string" || !(GRADERS as readonly string[]).includes(grader)) {
      throw validationError("grader", "grader must be one of: contains, completes.");
    }
    out.grader = grader;
  }

  if (body["cases"] !== undefined) {
    out.cases = parseCases(body["cases"]);
  } else if (mode === "create") {
    throw validationError("cases", "cases is required.");
  }

  if (mode === "patch" && Object.keys(out).length === 0) {
    throw validationError("body", "Provide at least one field to update.");
  }
  return out;
}

function parseCases(raw: unknown): SuiteCase[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 20) {
    throw validationError("cases", "cases must contain 1–20 items.");
  }
  return raw.map((item, i) => {
    if (!isPlainObject(item)) throw validationError(`cases[${i}]`, "Each case must be an object.");
    for (const key of Object.keys(item)) {
      if (key !== "task" && key !== "expectContains") {
        throw new ListingError(422, "unknown_field", `Unknown field: cases[${i}].${key}.`, [
          { path: `cases[${i}].${key}`, issue: "unknown_field", message: `Unknown field: ${key}` },
        ]);
      }
    }
    const task = item["task"];
    if (typeof task !== "string" || task.trim().length < 1 || task.trim().length > 500) {
      throw validationError(`cases[${i}].task`, "task must be 1–500 characters.");
    }
    const expectContains = item["expectContains"];
    if (expectContains === undefined || expectContains === null) {
      return { task: task.trim(), expectContains: null };
    }
    if (typeof expectContains !== "string" || expectContains.length > 200) {
      throw validationError(`cases[${i}].expectContains`, "expectContains must be at most 200 characters.");
    }
    const trimmed = expectContains.trim();
    return { task: task.trim(), expectContains: trimmed.length > 0 ? trimmed : null };
  });
}

/** Stored cases (JSONB) normalized to SuiteCase[]; malformed rows yield []. */
function storedCases(value: unknown): SuiteCase[] {
  if (!Array.isArray(value)) return [];
  const out: SuiteCase[] = [];
  for (const item of value) {
    if (!isPlainObject(item) || typeof item["task"] !== "string") continue;
    out.push({
      task: item["task"],
      expectContains: typeof item["expectContains"] === "string" ? item["expectContains"] : null,
    });
  }
  return out;
}

export function slugifySuiteName(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug.length > 0 ? slug : "suite";
}

type SuiteRow = typeof evalSuites.$inferSelect;

function suiteView(row: SuiteRow): Record<string, unknown> {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description ?? "",
    grader: row.grader,
    mandatory: row.mandatory ?? false,
    suiteVersion: row.suiteVersion ?? "1",
    caseCount: storedCases(row.cases).length,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Platform suites + the org's own suites (member only). */
export async function listSuites(
  db: Db,
  orgId: string,
  actorId: string,
): Promise<Array<Record<string, unknown>>> {
  await assertMember(db, orgId, actorId);
  const rows = await db
    .select()
    .from(evalSuites)
    .where(or(eq(evalSuites.organizationId, orgId), isNull(evalSuites.organizationId)))
    .orderBy(desc(evalSuites.createdAt));
  // Deterministic order: platform suites first (by slug), then org suites by creation.
  const platform = rows.filter((r) => r.organizationId === null).sort((a, b) => a.slug.localeCompare(b.slug));
  const own = rows.filter((r) => r.organizationId !== null);
  return [...platform, ...own].map(suiteView);
}

/** Create an org suite (write role). Slug defaults to slugify(name); 409 in org scope. */
export async function createSuite(
  db: Db,
  orgId: string,
  actorId: string,
  body: unknown,
): Promise<Record<string, unknown>> {
  const member = await assertMember(db, orgId, actorId);
  assertWriteRole(member);
  const parsed = parseSuiteBody(body, "create");
  const slug = parsed.slug ?? slugifySuiteName(parsed.name ?? "");

  // H-4: platform slugs (org-null eval_suites rows, plus the seeded
  // baselines) are reserved — an org suite can never shadow a platform
  // suite slug in slug-addressed lookups.
  const platformSlugRows = await db
    .select({ slug: evalSuites.slug })
    .from(evalSuites)
    .where(isNull(evalSuites.organizationId));
  const reservedSlugs = new Set([...HARDCODED_PLATFORM_SLUGS, ...platformSlugRows.map((r) => r.slug)]);
  if (reservedSlugs.has(slug)) {
    throw new ListingError(422, "platform_slug_reserved", "That slug is reserved for a platform eval suite. Choose another.");
  }

  const existing = await db
    .select({ id: evalSuites.id })
    .from(evalSuites)
    .where(and(eq(evalSuites.organizationId, orgId), eq(evalSuites.slug, slug)));
  if (existing[0]) {
    throw new ListingError(409, "slug_taken", "That eval suite slug is already taken in this organization. Choose another.");
  }

  try {
    const [row] = await db
      .insert(evalSuites)
      .values({
        organizationId: orgId,
        slug,
        name: parsed.name ?? "",
        description: parsed.description ?? "",
        cases: parsed.cases ?? [],
        grader: parsed.grader ?? "contains",
        mandatory: false,
        suiteVersion: "1",
        createdBy: actorId,
      })
      .returning();
    if (!row) throw new ListingError(500, "server_error", "Could not create the eval suite.");
    await recordAudit(db, {
      actor: actorId,
      action: "eval_suite.created",
      target: "eval_suite",
      inputSummary: { organizationId: orgId, suiteId: row.id, slug },
      result: "ok",
    });
    return suiteView(row);
  } catch (err) {
    if (err instanceof ListingError) throw err;
    const msg = err instanceof Error ? `${err.message} ${(err as { code?: string }).code ?? ""}` : String(err);
    if (msg.includes("23505") || msg.includes("unique")) {
      throw new ListingError(409, "slug_taken", "That eval suite slug is already taken in this organization. Choose another.");
    }
    throw err;
  }
}

/**
 * Partially update an org suite (write role). Platform/mandatory
 * suites → 403 mandatory_suite_immutable; another org's suite → 404.
 */
export async function updateSuite(
  db: Db,
  orgId: string,
  actorId: string,
  suiteId: string,
  patch: unknown,
): Promise<Record<string, unknown>> {
  const member = await assertMember(db, orgId, actorId);
  assertWriteRole(member);
  const parsed = parseSuiteBody(patch, "patch");

  const rows = await db.select().from(evalSuites).where(eq(evalSuites.id, suiteId));
  const suite = rows[0];
  if (!suite) throw new ListingError(404, "not_found", "Eval suite not found.");
  if (suite.organizationId !== orgId) {
    if (suite.organizationId === null) {
      throw new ListingError(403, "mandatory_suite_immutable", "Platform eval suites cannot be modified.");
    }
    throw new ListingError(404, "not_found", "Eval suite not found.");
  }
  if (suite.mandatory) {
    throw new ListingError(403, "mandatory_suite_immutable", "Mandatory eval suites cannot be modified.");
  }

  const set: Partial<typeof evalSuites.$inferInsert> = { updatedAt: new Date() };
  if (parsed.name !== undefined) set.name = parsed.name;
  if (parsed.description !== undefined) set.description = parsed.description;
  if (parsed.cases !== undefined) set.cases = parsed.cases;
  if (parsed.grader !== undefined) set.grader = parsed.grader;

  const [row] = await db.update(evalSuites).set(set).where(eq(evalSuites.id, suite.id)).returning();
  if (!row) throw new ListingError(500, "server_error", "Could not update the eval suite.");
  await recordAudit(db, {
    actor: actorId,
    action: "eval_suite.updated",
    target: "eval_suite",
    inputSummary: { organizationId: orgId, suiteId: row.id, slug: row.slug },
    result: "ok",
  });
  return suiteView(row);
}

/** Agent + publisher, or 404 when missing or owned by another org. */
async function findOrgAgent(
  db: Db,
  orgId: string,
  slug: string,
): Promise<{ agent: typeof agents.$inferSelect; publisher: typeof publishers.$inferSelect }> {
  const rows = await db
    .select({ agent: agents, publisher: publishers })
    .from(agents)
    .innerJoin(publishers, eq(publishers.id, agents.publisherId))
    .where(and(eq(agents.slug, slug), eq(publishers.organizationId, orgId)));
  const row = rows[0];
  if (!row) throw new ListingError(404, "not_found", "Agent not found.");
  return row;
}

/** A suite visible to the org (own or platform), or 404. Org row wins on slug. */
async function resolveSuite(
  db: Db,
  orgId: string,
  suiteId?: string,
  suiteSlug?: string,
): Promise<SuiteRow> {
  if (suiteId) {
    const rows = await db.select().from(evalSuites).where(eq(evalSuites.id, suiteId));
    const row = rows[0];
    if (!row || (row.organizationId !== null && row.organizationId !== orgId)) {
      throw new ListingError(404, "not_found", "Eval suite not found.");
    }
    return row;
  }
  const slug = suiteSlug ?? "core-tasks-v1";
  const rows = await db
    .select()
    .from(evalSuites)
    .where(and(eq(evalSuites.slug, slug), or(eq(evalSuites.organizationId, orgId), isNull(evalSuites.organizationId))));
  const row = rows.find((r) => r.organizationId === orgId) ?? rows[0];
  if (!row) throw new ListingError(404, "not_found", "Eval suite not found.");
  return row;
}

/** Recorded output text: run.output.text + trace refs joined. */
function recorderOutputText(output: unknown): string {
  if (!isPlainObject(output)) return "";
  const parts: string[] = [];
  if (typeof output["text"] === "string") parts.push(output["text"]);
  const trace = output["trace"];
  if (Array.isArray(trace)) {
    for (const entry of trace) {
      if (isPlainObject(entry) && typeof entry["ref"] === "string") parts.push(entry["ref"]);
    }
  }
  return parts.join(" ");
}

export interface RunSuiteInput {
  orgId: string;
  actorId: string;
  actorEmail: string;
  suiteId?: string;
  suiteSlug?: string;
  agentSlug: string;
  version?: string;
}

export interface RunSuiteResult {
  id: string;
  suiteId: string;
  suiteSlug: string;
  score: number;
  scoreBp: number;
  sampleSize: number;
  reproducibility: string;
  status: string;
  version: string;
}

/**
 * Run a suite against an org agent (write role). Published versions
 * execute through the real runtime (dry-run per case); submitted/
 * draft versions record playground dry-runs per case. Deterministic
 * runs additionally write an eval_results row for storefront scores.
 */
export async function runSuite(
  db: Db,
  input: RunSuiteInput,
  modelConfig: ModelConfig = {},
): Promise<RunSuiteResult> {
  const member = await assertMember(db, input.orgId, input.actorId);
  assertWriteRole(member);
  const suite = await resolveSuite(db, input.orgId, input.suiteId, input.suiteSlug);
  const { agent } = await findOrgAgent(db, input.orgId, input.agentSlug);
  const workspaceId = await resolveActorWorkspace(db, input.actorId);

  const cases = storedCases(suite.cases).slice(0, 20);
  const grader = suite.grader ?? "contains";

  let executedVersion = input.version ?? "";
  let scoreBp = 0;
  let providerKind = "";
  let reproducibility: string;
  let path: "executor" | "recorder";
  let caseRows: Array<{ task: string; status: string; passed: boolean }>;

  const published = await getAgentDetail(db, input.agentSlug, input.version);
  if (published) {
    path = "executor";
    // H-3: the eval executor respects the actor workspace kill switch
    // and the platform spend cap before executing (recorder exempt).
    const wsRows = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    if (wsRows[0]?.killSwitchEnabled) {
      throw new ListingError(403, "kill_switch_active", "Workspace kill switch is on — eval execution is stopped.");
    }
    await assertPlatformSpendWithinCap(db, { organizationId: input.orgId, source: "eval" });
    const provider = getProvider(modelConfig);
    providerKind = provider.kind;
    reproducibility = provider.kind === "deterministic-fake" ? "deterministic" : "flaky";
    const core = await runEvalSuiteCore(db, {
      workspaceId,
      agentSlug: input.agentSlug,
      actor: input.actorEmail,
      tasks: cases.map((c) => ({ task: c.task, expectContains: c.expectContains })),
      grader,
      provider,
      suiteName: suite.slug,
      version: input.version,
      // H-5: eval executor runs are provenance-tagged at INSERT.
      source: "eval",
      organizationId: input.orgId,
    });
    if (!core) throw new ListingError(404, "not_found", "Agent not found.");
    executedVersion = core.version;
    scoreBp = core.scoreBp;
    caseRows = core.cases;
  } else {
    path = "recorder";
    providerKind = "playground-recorder";
    reproducibility = "deterministic";
    caseRows = [];
    let passed = 0;
    for (const c of cases) {
      const result = await createPlaygroundRun(db, {
        orgId: input.orgId,
        actorId: input.actorId,
        actorEmail: input.actorEmail,
        slug: input.agentSlug,
        version: input.version,
        task: c.task,
        mode: "dry-run",
      });
      if (result.version) executedVersion = result.version;
      let ok = result.status === "completed";
      if (ok && grader === "contains" && c.expectContains) {
        ok = recorderOutputText(result.output).toLowerCase().includes(c.expectContains.toLowerCase());
      }
      if (ok) passed += 1;
      caseRows.push({ task: c.task, status: result.status, passed: ok });
    }
    scoreBp = cases.length > 0 ? Math.round((passed / cases.length) * 10_000) : 0;
  }

  const [runRow] = await db
    .insert(evalRuns)
    .values({
      suiteId: suite.id,
      agentId: agent.id,
      version: executedVersion || null,
      organizationId: input.orgId,
      status: "completed",
      scoreBp,
      sampleSize: cases.length,
      reproducibility,
      detail: { cases: caseRows, providerKind, path },
      createdBy: input.actorId,
      finishedAt: new Date(),
    })
    .returning();
  if (!runRow) throw new ListingError(500, "server_error", "Could not record the eval run.");

  if (reproducibility === "deterministic" && executedVersion) {
    await db.insert(evalResults).values({
      agentId: agent.id,
      version: executedVersion,
      suiteName: suite.slug,
      suiteId: suite.id,
      organizationId: input.orgId,
      score: scoreBp,
      sampleSize: cases.length,
      detail: { runId: runRow.id, reproducibility },
    });
  }

  await recordAudit(db, {
    actor: input.actorId,
    action: "eval.run",
    target: "eval_run",
    inputSummary: {
      organizationId: input.orgId,
      suiteId: suite.id,
      suiteSlug: suite.slug,
      agentSlug: input.agentSlug,
      version: executedVersion,
      runId: runRow.id,
      scoreBp,
      reproducibility,
      path,
    },
    result: "ok",
  });

  return {
    id: runRow.id,
    suiteId: suite.id,
    suiteSlug: suite.slug,
    score: scoreBp / 10_000,
    scoreBp,
    sampleSize: cases.length,
    reproducibility,
    status: "completed",
    version: executedVersion,
  };
}

/** The org agent's eval runs, newest first (member only). */
export async function listAgentEvalRuns(
  db: Db,
  orgId: string,
  actorId: string,
  slug: string,
): Promise<Array<Record<string, unknown>>> {
  await assertMember(db, orgId, actorId);
  const { agent } = await findOrgAgent(db, orgId, slug);
  const rows = await db
    .select()
    .from(evalRuns)
    .where(eq(evalRuns.agentId, agent.id))
    .orderBy(desc(evalRuns.createdAt))
    .limit(50);
  if (rows.length === 0) return [];
  const suiteRows = await db.select().from(evalSuites);
  const slugById = new Map(suiteRows.map((s) => [s.id, s.slug]));
  return rows.map((r) => ({
    id: r.id,
    suiteSlug: slugById.get(r.suiteId) ?? "",
    score: r.scoreBp === null ? null : r.scoreBp / 10_000,
    sampleSize: r.sampleSize,
    reproducibility: r.reproducibility,
    status: r.status,
    version: r.version,
    createdAt: r.createdAt.toISOString(),
  }));
}

export interface BaselineEntry {
  suiteSlug: string;
  latest: { score: number; sampleSize: number; date: string; runId: string } | null;
  previous: { score: number; sampleSize: number; date: string; runId: string } | null;
  regression: boolean;
}

/**
 * Per-suite baseline for an org agent (member only): latest and
 * previous completed deterministic runs; regression when the latest
 * score dropped more than 10 points (1000bp) below the previous.
 */
export async function getBaseline(
  db: Db,
  orgId: string,
  actorId: string,
  slug: string,
): Promise<{ items: BaselineEntry[] }> {
  await assertMember(db, orgId, actorId);
  const { agent } = await findOrgAgent(db, orgId, slug);
  const suites = await db
    .select()
    .from(evalSuites)
    .where(or(eq(evalSuites.organizationId, orgId), isNull(evalSuites.organizationId)));

  const items: BaselineEntry[] = [];
  for (const suite of suites) {
    const rows = await db
      .select()
      .from(evalRuns)
      .where(
        and(
          eq(evalRuns.suiteId, suite.id),
          eq(evalRuns.agentId, agent.id),
          eq(evalRuns.status, "completed"),
          eq(evalRuns.reproducibility, "deterministic"),
        ),
      )
      .orderBy(desc(evalRuns.createdAt))
      .limit(2);
    const toEntry = (r: (typeof rows)[number] | undefined) =>
      r && r.scoreBp !== null
        ? { score: r.scoreBp / 10_000, sampleSize: r.sampleSize, date: r.createdAt.toISOString(), runId: r.id }
        : null;
    const latest = toEntry(rows[0]);
    const previous = toEntry(rows[1]);
    const regression = Boolean(
      latest && previous && rows[0] && rows[1] && rows[0].scoreBp !== null && rows[1].scoreBp !== null &&
        rows[0].scoreBp + 1000 < rows[1].scoreBp,
    );
    items.push({ suiteSlug: suite.slug, latest, previous, regression });
  }
  return { items };
}
