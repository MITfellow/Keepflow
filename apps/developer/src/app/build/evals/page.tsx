"use client";

/**
 * /build/evals (D5): evaluation suites, platform-side runs, run history,
 * and score baselines.
 *
 * Contract (fixed backend, parallel build): session-cookie /dev/v1 calls via
 * @/lib/devApi. Scores are computed by platform runs only — this page never
 * sends score fields, and a server `unknown_field` rejection is shown with
 * the plain-language message below instead of a raw field name.
 */

import { useEffect, useState } from "react";
import { Badge, Button, Select, TextArea, TextField } from "@agentstore/ui";
import type { StatusTone } from "@agentstore/ui";
import {
  DevApiError,
  createEvalSuite,
  getEvalBaseline,
  isUnavailableError,
  listAgentEvalRuns,
  listEvalSuites,
  listOrgAgents,
  problemMessage,
  readStoredOrgId,
  runAgentEvals,
  updateEvalSuite,
  type EvalBaselineItem,
  type EvalRunSummary,
  type EvalSuiteSummary,
  type OrgAgentSummary,
  type ProblemField,
} from "@/lib/devApi";
import { EmptyState } from "@/components/EmptyState";

const MAX_CASES = 20;
const UNKNOWN_FIELD_MESSAGE =
  "Scores are computed by platform runs and cannot be set — remove score fields.";

type EvalGrader = "contains" | "completes";

interface CaseDraft {
  task: string;
  expectContains: string;
}

function emptyCase(): CaseDraft {
  return { task: "", expectContains: "" };
}

function formatDateTime(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatScore(score?: number | string | null): string {
  const numeric = typeof score === "string" ? Number(score) : score;
  if (typeof numeric !== "number" || Number.isNaN(numeric)) return "—";
  // Scores arrive either as a 0–1 fraction or already as a 0–100 percent.
  const percent = numeric >= 0 && numeric <= 1 ? numeric * 100 : numeric;
  return `${Number(percent.toFixed(1))}%`;
}

function normalizeGrader(value?: string): EvalGrader {
  return value === "completes" ? "completes" : "contains";
}

function graderLabel(value?: string): string {
  if (!value) return "—";
  if (value === "completes") return "Completes";
  if (value === "contains") return "Contains";
  return value;
}

function stateLabel(value: string): string {
  const spaced = value.replace(/[_-]+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function reproducibilityInfo(value?: string | null): {
  label: string;
  tone: StatusTone;
  flaky: boolean;
} {
  const raw = (value ?? "").trim();
  const normalized = raw.toLowerCase();
  if (normalized.includes("flaky")) {
    return { label: "Flaky", tone: "warning", flaky: true };
  }
  if (normalized.includes("determin")) {
    return { label: "Deterministic", tone: "success", flaky: false };
  }
  if (!raw) {
    return { label: "Not reported", tone: "neutral", flaky: false };
  }
  return { label: stateLabel(raw), tone: "neutral", flaky: false };
}

function errorCode(error: unknown): string | null {
  return error instanceof DevApiError ? error.code : null;
}

function errorFields(error: unknown): ProblemField[] {
  return error instanceof DevApiError ? error.fields : [];
}

/** Server text verbatim, except unknown_field which gets the plain message. */
function evalErrorMessage(error: unknown): string {
  if (error instanceof DevApiError && error.code === "unknown_field") {
    return UNKNOWN_FIELD_MESSAGE;
  }
  return problemMessage(error);
}

function renderFieldIssues(fields: ProblemField[]) {
  if (fields.length === 0) return null;
  return (
    <ul className="field-issues">
      {fields.map((field, index) => (
        <li key={`${field.path}-${index}`}>
          {field.path ? (
            <>
              <code>{field.path}</code>:{" "}
            </>
          ) : null}
          {field.message ?? field.issue ?? "Check this field and try again."}
        </li>
      ))}
    </ul>
  );
}

export default function EvalsPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  /* Agents */
  const [agents, setAgents] = useState<OrgAgentSummary[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsUnavailable, setAgentsUnavailable] = useState<string | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [selectedSlug, setSelectedSlug] = useState("");

  /* Suites */
  const [suites, setSuites] = useState<EvalSuiteSummary[]>([]);
  const [suitesLoading, setSuitesLoading] = useState(false);
  const [suitesUnavailable, setSuitesUnavailable] = useState<string | null>(null);
  const [suitesError, setSuitesError] = useState<string | null>(null);

  /* Suite create/edit form (one form, prefilled when editing) */
  const [editingSuite, setEditingSuite] = useState<EvalSuiteSummary | null>(null);
  const [suiteName, setSuiteName] = useState("");
  const [suiteDescription, setSuiteDescription] = useState("");
  const [suiteGrader, setSuiteGrader] = useState<EvalGrader>("contains");
  const [suiteCases, setSuiteCases] = useState<CaseDraft[]>([emptyCase()]);
  const [suiteFormBusy, setSuiteFormBusy] = useState(false);
  const [suiteFormError, setSuiteFormError] = useState<string | null>(null);
  const [suiteFormErrorCode, setSuiteFormErrorCode] = useState<string | null>(null);
  const [suiteFormFields, setSuiteFormFields] = useState<ProblemField[]>([]);
  const [suiteFormSuccess, setSuiteFormSuccess] = useState<string | null>(null);

  /* Run evaluations */
  const [runSuiteId, setRunSuiteId] = useState("");
  const [runVersion, setRunVersion] = useState("");
  const [runBusy, setRunBusy] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [runErrorCode, setRunErrorCode] = useState<string | null>(null);
  const [runErrorFields, setRunErrorFields] = useState<ProblemField[]>([]);
  const [lastRun, setLastRun] = useState<EvalRunSummary | null>(null);

  /* Run history */
  const [runs, setRuns] = useState<EvalRunSummary[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsUnavailable, setRunsUnavailable] = useState<string | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);

  /* Baselines */
  const [baseline, setBaseline] = useState<EvalBaselineItem[]>([]);
  const [baselineLoading, setBaselineLoading] = useState(false);
  const [baselineUnavailable, setBaselineUnavailable] = useState<string | null>(null);
  const [baselineError, setBaselineError] = useState<string | null>(null);

  async function loadSuites(id: string) {
    setSuitesLoading(true);
    setSuitesUnavailable(null);
    setSuitesError(null);
    try {
      const result = await listEvalSuites(id);
      setSuites(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setSuites([]);
      if (isUnavailableError(error)) {
        setSuitesUnavailable(
          `${problemMessage(error)} Your evaluation suites could not be loaded.`,
        );
      } else {
        setSuitesError(evalErrorMessage(error));
      }
    } finally {
      setSuitesLoading(false);
    }
  }

  async function loadHistory(id: string, slug: string) {
    if (!slug) {
      setRuns([]);
      return;
    }
    setRunsLoading(true);
    setRunsUnavailable(null);
    setRunsError(null);
    try {
      const result = await listAgentEvalRuns(id, slug);
      setRuns(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setRuns([]);
      if (isUnavailableError(error)) {
        setRunsUnavailable(
          `${problemMessage(error)} Evaluation runs could not be loaded.`,
        );
      } else {
        setRunsError(evalErrorMessage(error));
      }
    } finally {
      setRunsLoading(false);
    }
  }

  async function loadBaseline(id: string, slug: string) {
    if (!slug) {
      setBaseline([]);
      return;
    }
    setBaselineLoading(true);
    setBaselineUnavailable(null);
    setBaselineError(null);
    try {
      const result = await getEvalBaseline(id, slug);
      setBaseline(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setBaseline([]);
      if (isUnavailableError(error)) {
        setBaselineUnavailable(
          `${problemMessage(error)} Baselines could not be loaded.`,
        );
      } else {
        setBaselineError(evalErrorMessage(error));
      }
    } finally {
      setBaselineLoading(false);
    }
  }

  async function initEvals(id: string) {
    setAgentsLoading(true);
    setAgentsUnavailable(null);
    setAgentsError(null);
    let firstSlug = "";
    try {
      const result = await listOrgAgents(id);
      const items = Array.isArray(result.items) ? result.items : [];
      setAgents(items);
      firstSlug = items[0]?.slug ?? "";
      if (firstSlug) {
        setSelectedSlug(firstSlug);
      }
    } catch (error) {
      setAgents([]);
      if (isUnavailableError(error)) {
        setAgentsUnavailable(
          `${problemMessage(error)} Your agents could not be loaded.`,
        );
      } else {
        setAgentsError(evalErrorMessage(error));
      }
    } finally {
      setAgentsLoading(false);
    }
    void loadSuites(id);
    if (firstSlug) {
      void loadHistory(id, firstSlug);
      void loadBaseline(id, firstSlug);
    }
  }

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void initEvals(stored);
    }
    // Mount-only org read, mirroring /build/studio.
  }, []);

  function onSelectAgent(slug: string) {
    setSelectedSlug(slug);
    setLastRun(null);
    setRunError(null);
    setRunErrorCode(null);
    setRunErrorFields([]);
    setRuns([]);
    setRunsUnavailable(null);
    setRunsError(null);
    setBaseline([]);
    setBaselineUnavailable(null);
    setBaselineError(null);
    if (orgId && slug) {
      void loadHistory(orgId, slug);
      void loadBaseline(orgId, slug);
    }
  }

  /* ---- Suite form ---- */

  function resetSuiteForm() {
    setEditingSuite(null);
    setSuiteName("");
    setSuiteDescription("");
    setSuiteGrader("contains");
    setSuiteCases([emptyCase()]);
    setSuiteFormError(null);
    setSuiteFormErrorCode(null);
    setSuiteFormFields([]);
    setSuiteFormSuccess(null);
  }

  function startEditSuite(suite: EvalSuiteSummary) {
    setEditingSuite(suite);
    setSuiteName(suite.name);
    setSuiteDescription(suite.description ?? "");
    setSuiteGrader(normalizeGrader(suite.grader));
    setSuiteCases(
      suite.cases && suite.cases.length > 0
        ? suite.cases.map((caseItem) => ({
            task: caseItem.task ?? "",
            expectContains: caseItem.expectContains ?? "",
          }))
        : [emptyCase()],
    );
    setSuiteFormError(null);
    setSuiteFormErrorCode(null);
    setSuiteFormFields([]);
    setSuiteFormSuccess(null);
  }

  function updateCase(index: number, patch: Partial<CaseDraft>) {
    setSuiteCases((previous) =>
      previous.map((caseDraft, caseIndex) =>
        caseIndex === index ? { ...caseDraft, ...patch } : caseDraft,
      ),
    );
  }

  function addCase() {
    setSuiteCases((previous) =>
      previous.length >= MAX_CASES ? previous : [...previous, emptyCase()],
    );
  }

  function removeCase(index: number) {
    setSuiteCases((previous) =>
      previous.length <= 1
        ? previous
        : previous.filter((_, caseIndex) => caseIndex !== index),
    );
  }

  async function submitSuiteForm(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId) return;
    setSuiteFormError(null);
    setSuiteFormErrorCode(null);
    setSuiteFormFields([]);
    setSuiteFormSuccess(null);

    const trimmedName = suiteName.trim();
    if (!trimmedName) {
      setSuiteFormError("Give the suite a name.");
      return;
    }

    const drafts = suiteCases.map((caseDraft) => ({
      task: caseDraft.task.trim(),
      expectContains: caseDraft.expectContains.trim(),
    }));
    const filled = drafts.filter(
      (caseDraft) => caseDraft.task || caseDraft.expectContains,
    );
    const incompleteIndex = filled.findIndex((caseDraft) => !caseDraft.task);
    if (incompleteIndex >= 0) {
      setSuiteFormError(
        `Case ${incompleteIndex + 1} needs a task. Add a task or remove that case.`,
      );
      return;
    }
    if (!editingSuite && filled.length === 0) {
      setSuiteFormError("Add at least one case with a task.");
      return;
    }
    const casesPayload = filled.map((caseDraft) =>
      caseDraft.expectContains
        ? { task: caseDraft.task, expectContains: caseDraft.expectContains }
        : { task: caseDraft.task },
    );

    setSuiteFormBusy(true);
    try {
      if (editingSuite) {
        const updated = await updateEvalSuite(orgId, editingSuite.id, {
          name: trimmedName,
          description: suiteDescription.trim() || undefined,
          // Blank rows on edit mean "keep existing cases": omit cases entirely.
          cases: casesPayload.length > 0 ? casesPayload : undefined,
          grader: suiteGrader,
        });
        const merged: EvalSuiteSummary = {
          ...editingSuite,
          ...updated,
          cases: updated.cases ?? editingSuite.cases,
          caseCount:
            updated.caseCount ??
            (casesPayload.length > 0
              ? casesPayload.length
              : editingSuite.caseCount),
        };
        setSuites((previous) =>
          previous.map((suite) => (suite.id === merged.id ? merged : suite)),
        );
        resetSuiteForm();
        setSuiteFormSuccess(`Saved suite “${merged.name}”.`);
      } else {
        const created = await createEvalSuite(orgId, {
          name: trimmedName,
          description: suiteDescription.trim() || undefined,
          cases: casesPayload,
          grader: suiteGrader,
        });
        const createdSummary: EvalSuiteSummary = {
          ...created,
          caseCount: created.caseCount ?? casesPayload.length,
        };
        setSuites((previous) => [
          createdSummary,
          ...previous.filter((suite) => suite.id !== createdSummary.id),
        ]);
        setRunSuiteId(createdSummary.id);
        resetSuiteForm();
        setSuiteFormSuccess(`Created suite “${createdSummary.name}”.`);
      }
    } catch (error) {
      setSuiteFormErrorCode(errorCode(error));
      setSuiteFormFields(errorFields(error));
      setSuiteFormError(
        isUnavailableError(error) && errorCode(error) !== "unknown_field"
          ? `${evalErrorMessage(error)} No suite was saved.`
          : evalErrorMessage(error),
      );
    } finally {
      setSuiteFormBusy(false);
    }
  }

  /* ---- Run evaluations ---- */

  async function submitRun(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId || !selectedSlug) return;
    setRunError(null);
    setRunErrorCode(null);
    setRunErrorFields([]);
    if (!runSuiteId) {
      setRunError("Select an evaluation suite to run.");
      setLastRun(null);
      return;
    }
    setRunBusy(true);
    setLastRun(null);
    try {
      const created = await runAgentEvals(orgId, selectedSlug, {
        suiteId: runSuiteId,
        version: runVersion.trim() || undefined,
      });
      setLastRun(created);
      void loadHistory(orgId, selectedSlug);
      void loadBaseline(orgId, selectedSlug);
    } catch (error) {
      setRunErrorCode(errorCode(error));
      setRunErrorFields(errorFields(error));
      setRunError(
        isUnavailableError(error)
          ? `${evalErrorMessage(error)} No evaluation run was started.`
          : evalErrorMessage(error),
      );
    } finally {
      setRunBusy(false);
    }
  }

  const platformSuites = suites.filter((suite) => suite.mandatory);
  const yourSuites = suites.filter((suite) => !suite.mandatory);
  const editingHasCases =
    editingSuite !== null &&
    editingSuite.cases !== undefined &&
    editingSuite.cases.length > 0;
  const lastRunReproducibility = lastRun
    ? reproducibilityInfo(lastRun.reproducibility)
    : null;

  function renderSuiteRow(suite: EvalSuiteSummary) {
    const isEditing = editingSuite?.id === suite.id;
    return (
      <li key={suite.id} className="eval-suite-row">
        <div className="eval-suite-main">
          <span className="eval-suite-name">{suite.name}</span>{" "}
          <span className="eval-badges">
            {suite.mandatory ? (
              <Badge tone="info">Platform · mandatory — cannot be edited</Badge>
            ) : (
              <Badge tone="neutral">Your suite</Badge>
            )}
            {suite.suiteVersion ? (
              <Badge tone="neutral">Suite version {suite.suiteVersion}</Badge>
            ) : null}
          </span>
          {suite.description ? <div>{suite.description}</div> : null}
          <div className="eval-meta">
            Slug <code>{suite.slug}</code> · Grader {graderLabel(suite.grader)} ·{" "}
            {typeof suite.caseCount === "number"
              ? `${suite.caseCount} cases`
              : "Case count not reported"}
            {suite.createdAt
              ? ` · Created ${formatDateTime(suite.createdAt)}`
              : ""}
          </div>
        </div>
        {!suite.mandatory ? (
          isEditing ? (
            <Badge tone="info">Editing below</Badge>
          ) : (
            <Button
              type="button"
              variant="secondary"
              size="large"
              aria-label={`Edit suite ${suite.name}`}
              onClick={() => startEditSuite(suite)}
            >
              Edit suite
            </Button>
          )
        ) : null}
      </li>
    );
  }

  if (!orgChecked) {
    return (
      <>
        <h1>Evaluations</h1>
        <p role="status">Loading evaluations…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Evaluations"
        description="Select or create an organization first. No organization is stored in this browser yet, so evaluation suites, runs, history, and baselines cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Evaluations</h1>
          <p>
            Define evaluation suites, run them against an agent, and compare
            each result with the previous run. Scores come from platform runs
            only — they cannot be entered or edited here.
          </p>
        </div>
      </div>

      {/* Suites */}
      <section className="panel" aria-labelledby="evals-suites-title">
        <h2 id="evals-suites-title">Evaluation suites</h2>
        <p>
          Platform mandatory suites apply to every agent and cannot be edited.
          Your suites are used for your organization’s runs.
        </p>

        {suitesUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Eval service not connected yet</p>
            <p>{suitesUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadSuites(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {suitesError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Evaluation suites could not be loaded</p>
            <p>{suitesError}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadSuites(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {suitesLoading ? <p role="status">Loading evaluation suites…</p> : null}

        {!suitesLoading && !suitesUnavailable && !suitesError ? (
          <>
            <h3 className="eval-group-title">Platform mandatory</h3>
            {platformSuites.length === 0 ? (
              <p className="field-note">
                No platform mandatory suites are listed.
              </p>
            ) : (
              <ul className="eval-suite-list">
                {platformSuites.map((suite) => renderSuiteRow(suite))}
              </ul>
            )}

            <h3 className="eval-group-title">Your suites</h3>
            {yourSuites.length === 0 ? (
              <p className="field-note">
                No suites yet. Create your first suite below.
              </p>
            ) : (
              <ul className="eval-suite-list">
                {yourSuites.map((suite) => renderSuiteRow(suite))}
              </ul>
            )}
          </>
        ) : null}

        {suiteFormSuccess ? (
          <p className="notice notice-success" role="status">
            {suiteFormSuccess}
          </p>
        ) : null}

        {suiteFormError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Evaluation suite could not be saved</p>
            <p>{suiteFormError}</p>
            {renderFieldIssues(suiteFormFields)}
            {suiteFormErrorCode ? (
              <p className="field-note">
                Server code: <code>{suiteFormErrorCode}</code>.
              </p>
            ) : null}
          </div>
        ) : null}

        <form className="form-stack" onSubmit={submitSuiteForm} noValidate>
          <h3>{editingSuite ? "Edit suite" : "Create a suite"}</h3>
          {editingSuite ? (
            <p className="field-note">
              Editing “{editingSuite.name}” (<code>{editingSuite.slug}</code>).
              Saving replaces the fields below.
            </p>
          ) : null}
          <p className="field-note">
            Scores are computed by platform runs and cannot be set.
          </p>

          <TextField
            id="eval-suite-name"
            label="Suite name"
            required
            value={suiteName}
            onChange={(event) => setSuiteName(event.target.value)}
          />
          <TextArea
            id="eval-suite-description"
            label="Description"
            rows={3}
            value={suiteDescription}
            onChange={(event) => setSuiteDescription(event.target.value)}
          />
          <Select
            id="eval-suite-grader"
            label="Grader"
            value={suiteGrader}
            onChange={(event) =>
              setSuiteGrader(event.target.value as EvalGrader)
            }
          >
            <option value="contains">Contains — output must contain text</option>
            <option value="completes">Completes — output must complete the task</option>
          </Select>

          {editingSuite && !editingHasCases ? (
            <p className="field-note">
              The case list is not included in the suite list. Leave the case
              rows blank to keep the existing cases unchanged, or add tasks to
              replace the whole case list.
            </p>
          ) : null}

          <fieldset className="eval-cases-fieldset">
            <legend>Cases</legend>
            {suiteCases.map((caseDraft, index) => (
              <div key={index} className="eval-case-row">
                <div className="eval-case-row-head">
                  <span className="eval-case-title">Case {index + 1}</span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="large"
                    disabled={suiteCases.length <= 1}
                    aria-label={`Remove case ${index + 1}`}
                    onClick={() => removeCase(index)}
                  >
                    Remove case
                  </Button>
                </div>
                <TextArea
                  id={`eval-case-${index + 1}-task`}
                  label={`Case ${index + 1} task`}
                  required={!editingSuite}
                  rows={3}
                  value={caseDraft.task}
                  onChange={(event) =>
                    updateCase(index, { task: event.target.value })
                  }
                />
                <TextField
                  id={`eval-case-${index + 1}-expect`}
                  label={`Case ${index + 1} expected contains (optional)`}
                  value={caseDraft.expectContains}
                  hint="Text the agent output must contain. Leave blank if the completer grader judges it."
                  onChange={(event) =>
                    updateCase(index, { expectContains: event.target.value })
                  }
                />
              </div>
            ))}

            <p className="field-note" aria-live="polite">
              {suiteCases.length} of {MAX_CASES} cases
            </p>
            <div className="release-actions-row">
              <Button
                type="button"
                variant="secondary"
                size="large"
                disabled={suiteCases.length >= MAX_CASES}
                onClick={addCase}
              >
                Add case
              </Button>
            </div>
          </fieldset>

          <div className="release-actions-row">
            <Button type="submit" size="large" loading={suiteFormBusy}>
              {editingSuite ? "Save changes" : "Create suite"}
            </Button>
            {editingSuite ? (
              <Button
                type="button"
                variant="secondary"
                size="large"
                onClick={resetSuiteForm}
              >
                Cancel edit
              </Button>
            ) : null}
          </div>
        </form>
      </section>

      {/* Run evaluations */}
      <section className="panel" aria-labelledby="evals-run-title">
        <h2 id="evals-run-title">Run evaluations</h2>
        <p>
          Runs execute platform-side (dry-run). You cannot edit scores or
          cherry-pick cases — results are stored with sample size and date.
        </p>

        {agentsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Agent service not connected yet</p>
            <p>{agentsUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void initEvals(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {agentsError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Agents could not be loaded</p>
            <p>{agentsError}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void initEvals(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {agentsLoading ? <p role="status">Loading agents…</p> : null}

        {!agentsLoading && !agentsUnavailable && !agentsError && agents.length === 0 ? (
          <>
            <p className="field-note">
              No agents yet. Create an agent first, then come back to run
              evaluations against it.
            </p>
            <p>
              <a className="button button-primary" href="/agents/new">
                New agent
              </a>
            </p>
          </>
        ) : null}

        {agents.length > 0 ? (
          <form className="form-stack" onSubmit={submitRun} noValidate>
            <Select
              id="eval-run-agent"
              label="Agent"
              required
              value={selectedSlug}
              disabled={agentsLoading}
              onChange={(event) => onSelectAgent(event.target.value)}
            >
              <option value="">Select an agent</option>
              {agents.map((agent) => (
                <option key={agent.slug} value={agent.slug}>
                  {agent.name} ({agent.slug})
                </option>
              ))}
            </Select>

            <Select
              id="eval-run-suite"
              label="Evaluation suite"
              required
              value={runSuiteId}
              disabled={suites.length === 0}
              onChange={(event) => setRunSuiteId(event.target.value)}
            >
              <option value="">Select a suite</option>
              {suites.map((suite) => (
                <option key={suite.id} value={suite.id}>
                  {suite.name} ({suite.slug})
                  {suite.mandatory ? " — Platform mandatory" : ""}
                  {typeof suite.caseCount === "number"
                    ? ` · ${suite.caseCount} cases`
                    : ""}
                </option>
              ))}
            </Select>
            {suites.length === 0 ? (
              <p className="field-note">
                No evaluation suites are available yet. Create a suite above
                first.
              </p>
            ) : null}

            <TextField
              id="eval-run-version"
              label="Version (optional)"
              value={runVersion}
              hint="Leave blank to run the latest version."
              onChange={(event) => setRunVersion(event.target.value)}
            />

            <div aria-live="polite" aria-atomic="true">
              {runBusy ? <p role="status">Running evaluations…</p> : null}

              {runError ? (
                <div className="banner banner-danger" role="alert">
                  <p className="banner-title">Evaluation run did not start</p>
                  <p>{runError}</p>
                  {renderFieldIssues(runErrorFields)}
                  {runErrorCode ? (
                    <p className="field-note">
                      Server code: <code>{runErrorCode}</code>.
                    </p>
                  ) : null}
                </div>
              ) : null}

              {lastRun && lastRunReproducibility ? (
                <>
                  <div className="notice notice-success eval-run-result" role="status">
                    <span>
                      Score{" "}
                      <strong className="eval-score">
                        {formatScore(lastRun.score)}
                      </strong>
                    </span>
                    <span>
                      Sample size{" "}
                      {typeof lastRun.sampleSize === "number"
                        ? lastRun.sampleSize
                        : "—"}
                    </span>
                    <Badge tone={lastRunReproducibility.tone}>
                      {lastRunReproducibility.label}
                    </Badge>
                    {lastRun.suiteSlug ? (
                      <span>
                        Suite <code>{lastRun.suiteSlug}</code>
                      </span>
                    ) : null}
                    {lastRun.version ? (
                      <span>
                        Version <code>{lastRun.version}</code>
                      </span>
                    ) : null}
                    {lastRun.status ? (
                      <span>Status {stateLabel(lastRun.status)}</span>
                    ) : null}
                  </div>
                  {lastRunReproducibility.flaky ? (
                    <p className="field-note">
                      This flaky result is excluded from storefront scores
                      until a deterministic run passes.
                    </p>
                  ) : null}
                </>
              ) : null}
            </div>

            <div className="release-actions-row">
              <Button
                type="submit"
                size="large"
                loading={runBusy}
                disabled={!selectedSlug || !runSuiteId || runBusy}
              >
                Run evaluations
              </Button>
              {!selectedSlug ? (
                <span className="field-note">Select an agent above first.</span>
              ) : !runSuiteId ? (
                <span className="field-note">Select a suite above first.</span>
              ) : null}
            </div>
          </form>
        ) : null}
      </section>

      {/* Run history */}
      <section className="panel" aria-labelledby="evals-history-title">
        <h2 id="evals-history-title">Run history</h2>
        <p>
          {selectedSlug
            ? `Evaluation runs recorded for ${selectedSlug}, newest first as returned by the service.`
            : "Select an agent above to see its evaluation runs."}
        </p>

        {runsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Eval service not connected yet</p>
            <p>{runsUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadHistory(orgId, selectedSlug)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {runsError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Evaluation runs could not be loaded</p>
            <p>{runsError}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadHistory(orgId, selectedSlug)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {runsLoading ? <p role="status">Loading evaluation runs…</p> : null}

        {!runsLoading &&
        !runsUnavailable &&
        !runsError &&
        selectedSlug &&
        runs.length === 0 ? (
          <p className="field-note">
            No evaluation runs yet for this agent.
          </p>
        ) : null}

        {runs.length > 0 ? (
          <div className="eval-table-wrap">
            <table className="eval-table eval-table--stack">
              <caption>Evaluation runs for {selectedSlug}</caption>
              <thead>
                <tr>
                  <th scope="col">Suite</th>
                  <th scope="col">Score</th>
                  <th scope="col">Sample</th>
                  <th scope="col">Reproducibility</th>
                  <th scope="col">Version</th>
                  <th scope="col">Date</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => {
                  const reproducibility = reproducibilityInfo(run.reproducibility);
                  return (
                    <tr key={run.id}>
                      <td data-label="Suite">
                        <code>{run.suiteSlug}</code>
                      </td>
                      <td data-label="Score">
                        <span className="eval-score">
                          {formatScore(run.score)}
                        </span>
                      </td>
                      <td data-label="Sample">
                        {typeof run.sampleSize === "number"
                          ? run.sampleSize
                          : "—"}
                      </td>
                      <td data-label="Reproducibility">
                        <Badge tone={reproducibility.tone}>
                          {reproducibility.label}
                        </Badge>
                        {reproducibility.flaky ? (
                          <div className="eval-meta">
                            excluded from storefront scores until a
                            deterministic run passes
                          </div>
                        ) : null}
                      </td>
                      <td data-label="Version">
                        {run.version ? <code>{run.version}</code> : "—"}
                      </td>
                      <td data-label="Date">{formatDateTime(run.createdAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}

        <div className="release-actions-row">
          <Button
            type="button"
            variant="secondary"
            size="large"
            loading={runsLoading}
            disabled={!selectedSlug || runsLoading}
            onClick={() => void loadHistory(orgId, selectedSlug)}
          >
            Refresh runs
          </Button>
          {!selectedSlug ? (
            <span className="field-note">Select an agent above first.</span>
          ) : null}
        </div>
      </section>

      {/* Baselines */}
      <section className="panel" aria-labelledby="evals-baseline-title">
        <h2 id="evals-baseline-title">Baselines</h2>
        <p>
          {selectedSlug
            ? `Latest score against the previous run for ${selectedSlug}, per suite.`
            : "Select an agent above to see its baselines."}
        </p>

        {baselineUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Eval service not connected yet</p>
            <p>{baselineUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadBaseline(orgId, selectedSlug)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {baselineError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Baselines could not be loaded</p>
            <p>{baselineError}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadBaseline(orgId, selectedSlug)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {baselineLoading ? <p role="status">Loading baselines…</p> : null}

        {!baselineLoading &&
        !baselineUnavailable &&
        !baselineError &&
        selectedSlug &&
        baseline.length === 0 ? (
          <p className="field-note">
            No baseline yet. Run evaluations for this agent to create one.
          </p>
        ) : null}

        {baseline.length > 0 ? (
          <ul className="eval-baseline-list">
            {baseline.map((item) => (
              <li key={item.suiteSlug} className="eval-baseline-row">
                <div className="eval-baseline-main">
                  <span className="eval-suite-name">
                    <code>{item.suiteSlug}</code>
                  </span>{" "}
                  {item.regression ? (
                    <Badge tone="danger">Regression</Badge>
                  ) : null}
                  <div className="eval-baseline-scores">
                    <div className="eval-baseline-score-block">
                      <div className="eval-baseline-score-label">Latest</div>
                      {item.latest ? (
                        <>
                          <div className="eval-baseline-score-value">
                            {formatScore(item.latest.score)}
                          </div>
                          <div className="eval-meta">
                            Sample{" "}
                            {typeof item.latest.sampleSize === "number"
                              ? item.latest.sampleSize
                              : "—"}{" "}
                            · {formatDateTime(item.latest.date)}
                            {item.latest.runId
                              ? ` · Run ${item.latest.runId}`
                              : ""}
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="eval-baseline-score-value">
                            No baseline yet
                          </div>
                          <div className="eval-meta">
                            Run evaluations to create a baseline.
                          </div>
                        </>
                      )}
                    </div>
                    <div className="eval-baseline-score-block">
                      <div className="eval-baseline-score-label">Previous</div>
                      {item.previous ? (
                        <>
                          <div className="eval-baseline-score-value">
                            {formatScore(item.previous.score)}
                          </div>
                          <div className="eval-meta">
                            Sample{" "}
                            {typeof item.previous.sampleSize === "number"
                              ? item.previous.sampleSize
                              : "—"}{" "}
                            · {formatDateTime(item.previous.date)}
                            {item.previous.runId
                              ? ` · Run ${item.previous.runId}`
                              : ""}
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="eval-baseline-score-value">
                            No previous run yet
                          </div>
                          <div className="eval-meta">
                            A second run creates a comparison.
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </>
  );
}
