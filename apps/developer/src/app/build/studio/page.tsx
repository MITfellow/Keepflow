"use client";

/**
 * /build/studio (D4): tools, scope lint, playground, and packaging.
 *
 * Contract (fixed backend, parallel build): session-cookie /dev/v1 calls via
 * @/lib/devApi. Playground create is agent-scoped; list/detail are
 * org-scoped (.../organizations/:orgId/playground-runs). Lint sends no
 * manifest override, so the backend lints the stored draft and compares
 * permissions with the previous version (widening). Packaging never takes
 * a private key in this browser: signing/submission stay in Releases (D3).
 */

import { useEffect, useState } from "react";
import { Badge, Button, Checkbox, Select, TextArea, TextField } from "@agentstore/ui";
import type { StatusTone } from "@agentstore/ui";
import {
  DevApiError,
  asRecord,
  createPlaygroundRun,
  disableOrgTool,
  getOrgAgent,
  getPlaygroundRun,
  isUnavailableError,
  lintAgent,
  listOrgAgents,
  listOrgTools,
  listPlaygroundRuns,
  packageAgent,
  pickString,
  problemMessage,
  readStoredOrgId,
  registerOrgTool,
  setLiveTestOptIn,
  type LintFinding,
  type OrgAgentDetail,
  type OrgAgentSummary,
  type OrgTool,
  type OrgToolRisk,
  type PackageAgentResult,
  type PlaygroundMode,
  type PlaygroundRunCreated,
  type PlaygroundRunDetail,
  type PlaygroundRunEvent,
  type PlaygroundRunSummary,
} from "@/lib/devApi";
import { EmptyState } from "@/components/EmptyState";
import { DesktopAvailabilityCard } from "./DesktopAvailabilityCard";

const EDITABLE_STATES = new Set(["draft", "changes_requested"]);
const DEFAULT_TASK =
  "Summarize what this agent would do with: example request";

function toneForState(state: string): StatusTone {
  switch (state) {
    case "live":
    case "published":
    case "approved":
      return "success";
    case "changes_requested":
    case "rolled_back":
      return "warning";
    case "rejected":
    case "suspended":
    case "revoked":
    case "removed":
      return "danger";
    case "draft":
    case "submitted":
    case "validating":
    case "scanning":
    case "evaluating":
    case "in_review":
    case "scheduled":
    case "rolling_out":
      return "info";
    default:
      return "neutral";
  }
}

function stateLabel(state: string): string {
  const spaced = state.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function formatDateTime(value?: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function parseComma(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function humanizeCode(code: string): string {
  const cleaned = code.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : code;
}

function endpointHost(endpointUrl?: string | null): string {
  if (!endpointUrl) return "—";
  try {
    return new URL(endpointUrl).host || "—";
  } catch {
    return "—";
  }
}

function toneForRisk(risk?: string): StatusTone {
  switch ((risk ?? "").toLowerCase()) {
    case "low":
      return "success";
    case "medium":
      return "warning";
    case "high":
      return "danger";
    default:
      return "neutral";
  }
}

function toneForSeverity(severity: string): StatusTone {
  switch (severity) {
    case "error":
      return "danger";
    case "warning":
      return "warning";
    case "info":
      return "info";
    default:
      return "neutral";
  }
}

function toneForRunStatus(status: string): StatusTone {
  const normalized = status.toLowerCase();
  if (
    normalized.includes("fail") ||
    normalized.includes("error") ||
    normalized.includes("reject")
  ) {
    return "danger";
  }
  if (
    normalized === "completed" ||
    normalized === "complete" ||
    normalized === "succeeded" ||
    normalized === "success" ||
    normalized === "done" ||
    normalized === "finished"
  ) {
    return "success";
  }
  if (
    normalized.includes("run") ||
    normalized.includes("queue") ||
    normalized.includes("pending") ||
    normalized.includes("progress") ||
    normalized.includes("start")
  ) {
    return "info";
  }
  if (normalized.includes("cancel")) return "warning";
  return "neutral";
}

function modeLabel(mode?: string): string {
  return mode === "live-test" ? "Live test" : "Dry-run";
}

function prettyJson(value: unknown): string {
  if (value === undefined || value === null) return "—";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.stringify(JSON.parse(trimmed) as unknown, null, 2);
      } catch {
        return value;
      }
    }
    return value;
  }
  return JSON.stringify(value, null, 2);
}

function eventTypeOf(event: PlaygroundRunEvent): string {
  return (
    pickString(asRecord(event), ["type", "eventType", "event_type", "name", "kind"]) ??
    "Event"
  );
}

function eventTextOf(event: PlaygroundRunEvent): string | undefined {
  const record = asRecord(event);
  const title = pickString(record, ["title"]);
  const text = pickString(record, ["text", "message", "summary", "detail", "description"]);
  if (title && text && title !== text) return `${title} — ${text}`;
  return title ?? text;
}

function eventPayloadOf(event: PlaygroundRunEvent): unknown {
  const record = asRecord(event);
  if (record["payload"] !== undefined) return record["payload"];
  if (record["data"] !== undefined) return record["data"];
  if (record["output"] !== undefined) return record["output"];
  const excluded = new Set([
    "id",
    "type",
    "eventType",
    "event_type",
    "name",
    "kind",
    "title",
    "text",
    "message",
    "summary",
    "detail",
    "description",
    "createdAt",
    "at",
    "timestamp",
    "time",
  ]);
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!excluded.has(key)) rest[key] = value;
  }
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function eventCreatedOf(event: PlaygroundRunEvent): string | undefined {
  return pickString(asRecord(event), ["createdAt", "at", "timestamp", "time"]);
}

/** Plain-language hint for known playground error codes (server text stays first). */
function playgroundHint(code: string): string | undefined {
  switch (code) {
    case "live_test_not_enabled":
      return "Live test is not enabled for this organization. An owner or admin can turn on the opt-in above, then try again.";
    case "kill_switch_active":
      return "Live test is paused because the kill switch is active. Dry-run still works.";
    case "confirmation_required":
      return "Live test needs the confirmation checkbox above before it can run.";
    case "not_published":
      return "Live test runs the published version, and this agent has no published version to run. Publish it first, or use dry-run.";
    default:
      return undefined;
  }
}

export default function StudioPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  /* Agent selector + preview */
  const [agents, setAgents] = useState<OrgAgentSummary[]>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsUnavailable, setAgentsUnavailable] = useState<string | null>(null);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [selectedSlug, setSelectedSlug] = useState("");
  const [agentDetail, setAgentDetail] = useState<OrgAgentDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  /* Tools */
  const [tools, setTools] = useState<OrgTool[]>([]);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [toolsUnavailable, setToolsUnavailable] = useState<string | null>(null);
  const [toolSlug, setToolSlug] = useState("");
  const [toolName, setToolName] = useState("");
  const [toolDescription, setToolDescription] = useState("");
  const [toolScopes, setToolScopes] = useState("");
  const [toolRisk, setToolRisk] = useState<OrgToolRisk>("low");
  const [toolEndpoint, setToolEndpoint] = useState("");
  const [toolBusy, setToolBusy] = useState(false);
  const [disableBusyId, setDisableBusyId] = useState<string | null>(null);
  const [toolSuccess, setToolSuccess] = useState<string | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [toolErrorCode, setToolErrorCode] = useState<string | null>(null);

  /* Lint */
  const [lintBusy, setLintBusy] = useState(false);
  const [lintError, setLintError] = useState<string | null>(null);
  const [lintErrorCode, setLintErrorCode] = useState<string | null>(null);
  const [lintFindings, setLintFindings] = useState<LintFinding[] | null>(null);
  const [lintWidening, setLintWidening] = useState<LintFinding[]>([]);

  /* Playground */
  const [task, setTask] = useState(DEFAULT_TASK);
  const [mode, setMode] = useState<PlaygroundMode>("dry-run");
  const [confirmLive, setConfirmLive] = useState(false);
  const [liveOptIn, setLiveOptIn] = useState<boolean | null>(null);
  const [optInBusy, setOptInBusy] = useState(false);
  const [optInNote, setOptInNote] = useState<string | null>(null);
  const [optInError, setOptInError] = useState<string | null>(null);
  const [optInErrorCode, setOptInErrorCode] = useState<string | null>(null);
  const [runBusy, setRunBusy] = useState(false);
  const [runStatus, setRunStatus] = useState("");
  const [runError, setRunError] = useState<string | null>(null);
  const [runErrorCode, setRunErrorCode] = useState<string | null>(null);
  const [runErrorHint, setRunErrorHint] = useState<string | null>(null);
  const [lastCreated, setLastCreated] = useState<PlaygroundRunCreated | null>(null);
  const [runs, setRuns] = useState<PlaygroundRunSummary[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsUnavailable, setRunsUnavailable] = useState<string | null>(null);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [runDetail, setRunDetail] = useState<PlaygroundRunDetail | null>(null);
  const [runDetailBusy, setRunDetailBusy] = useState(false);
  const [runDetailError, setRunDetailError] = useState<string | null>(null);

  /* Package */
  const [packageBusy, setPackageBusy] = useState(false);
  const [packageError, setPackageError] = useState<string | null>(null);
  const [packageErrorCode, setPackageErrorCode] = useState<string | null>(null);
  const [packageResult, setPackageResult] = useState<PackageAgentResult | null>(null);

  function resetAgentScopedSections() {
    setAgentDetail(null);
    setDetailError(null);
    setLintError(null);
    setLintErrorCode(null);
    setLintFindings(null);
    setLintWidening([]);
    setConfirmLive(false);
    setRunStatus("");
    setRunError(null);
    setRunErrorCode(null);
    setRunErrorHint(null);
    setLastCreated(null);
    setRuns([]);
    setRunsUnavailable(null);
    setRunsError(null);
    setSelectedRunId(null);
    setRunDetail(null);
    setRunDetailError(null);
    setPackageError(null);
    setPackageErrorCode(null);
    setPackageResult(null);
  }

  async function loadTools(id: string) {
    setToolsLoading(true);
    setToolsUnavailable(null);
    try {
      const result = await listOrgTools(id);
      setTools(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setTools([]);
      if (isUnavailableError(error)) {
        setToolsUnavailable(
          `${problemMessage(error)} Your tools could not be loaded.`,
        );
      } else {
        setToolError(problemMessage(error));
        setToolErrorCode(error instanceof DevApiError ? error.code : null);
      }
    } finally {
      setToolsLoading(false);
    }
  }

  async function loadRuns(id: string) {
    setRunsLoading(true);
    setRunsUnavailable(null);
    setRunsError(null);
    try {
      const result = await listPlaygroundRuns(id);
      setRuns(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setRuns([]);
      if (isUnavailableError(error)) {
        setRunsUnavailable(
          `${problemMessage(error)} Playground runs could not be loaded.`,
        );
      } else {
        setRunsError(problemMessage(error));
      }
    } finally {
      setRunsLoading(false);
    }
  }

  async function loadRunDetail(id: string, runId: string) {
    setSelectedRunId(runId);
    setRunDetailBusy(true);
    setRunDetailError(null);
    try {
      const result = await getPlaygroundRun(id, runId);
      setRunDetail({
        run: result.run,
        events: Array.isArray(result.events) ? result.events : [],
        snapshot: result.snapshot,
      });
    } catch (error) {
      setRunDetail(null);
      setRunDetailError(
        isUnavailableError(error)
          ? `${problemMessage(error)} Run details could not be loaded.`
          : problemMessage(error),
      );
    } finally {
      setRunDetailBusy(false);
    }
  }

  async function loadAgentDetail(id: string, slug: string) {
    setDetailLoading(true);
    setDetailError(null);
    try {
      const result = await getOrgAgent(id, slug);
      setAgentDetail(result);
    } catch (error) {
      setAgentDetail(null);
      if (error instanceof DevApiError && error.status === 404) {
        setDetailError(
          "This agent could not be found for your organization, or the service is not connected yet.",
        );
      } else {
        setDetailError(problemMessage(error));
      }
    } finally {
      setDetailLoading(false);
    }
  }

  async function initStudio(id: string) {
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
        setAgentsError(problemMessage(error));
      }
    } finally {
      setAgentsLoading(false);
    }
    void loadTools(id);
    if (firstSlug) {
      void loadAgentDetail(id, firstSlug);
      void loadRuns(id);
    }
  }

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void initStudio(stored);
    }
    // Mount-only org read, mirroring /agents and /releases.
  }, []);

  function onSelectAgent(slug: string) {
    setSelectedSlug(slug);
    resetAgentScopedSections();
    if (orgId && slug) {
      void loadAgentDetail(orgId, slug);
      void loadRuns(orgId);
    }
  }

  /* ---- Tools actions ---- */

  function toolErrorFrom(error: unknown): { message: string; code: string | null } {
    const code = error instanceof DevApiError ? error.code : null;
    if (code === "ssrf_blocked") {
      const detail =
        error instanceof DevApiError ? error.detail : undefined;
      return {
        code,
        message:
          "Endpoint blocked: use a public https URL. Private, loopback and internal addresses are not allowed." +
          (detail ? ` ${detail}` : ""),
      };
    }
    if (code === "tool_slug_taken") {
      return {
        code,
        message: `${problemMessage(error)} A tool with this slug already exists in your organization. Choose a different slug.`,
      };
    }
    return { code, message: problemMessage(error) };
  }

  async function registerTool(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId) return;
    setToolSuccess(null);
    setToolError(null);
    setToolErrorCode(null);
    const slug = toolSlug.trim();
    if (!slug) {
      setToolError("Give the tool a slug, for example weather-lookup.");
      return;
    }
    setToolBusy(true);
    try {
      await registerOrgTool(orgId, {
        slug,
        name: toolName.trim() || undefined,
        description: toolDescription.trim() || undefined,
        scopes: parseComma(toolScopes),
        risk: toolRisk,
        endpointUrl: toolEndpoint.trim() || undefined,
      });
      setToolSuccess(`Registered tool “${slug}”.`);
      setToolSlug("");
      setToolName("");
      setToolDescription("");
      setToolScopes("");
      setToolEndpoint("");
      await loadTools(orgId);
    } catch (error) {
      const mapped = toolErrorFrom(error);
      setToolError(
        isUnavailableError(error) && mapped.code !== "ssrf_blocked"
          ? `${mapped.message} No tool was registered.`
          : mapped.message,
      );
      setToolErrorCode(mapped.code);
    } finally {
      setToolBusy(false);
    }
  }

  async function disableTool(tool: OrgTool) {
    if (!orgId) return;
    setDisableBusyId(tool.id);
    setToolError(null);
    setToolErrorCode(null);
    setToolSuccess(null);
    try {
      await disableOrgTool(orgId, tool.id);
      setToolSuccess(`Disabled tool “${tool.slug}”.`);
      await loadTools(orgId);
    } catch (error) {
      setToolError(problemMessage(error));
      setToolErrorCode(error instanceof DevApiError ? error.code : null);
    } finally {
      setDisableBusyId(null);
    }
  }

  /* ---- Lint ---- */

  async function runLint() {
    if (!orgId || !selectedSlug) return;
    setLintBusy(true);
    setLintError(null);
    setLintErrorCode(null);
    try {
      // No manifest override: the backend lints the stored draft and, with
      // no override, compares it with the previous version for widening.
      // Passing the draft itself would compare it with itself instead.
      const result = await lintAgent(orgId, selectedSlug);
      setLintFindings(Array.isArray(result.findings) ? result.findings : []);
      setLintWidening(Array.isArray(result.widening) ? result.widening : []);
    } catch (error) {
      setLintFindings(null);
      setLintWidening([]);
      setLintError(
        isUnavailableError(error)
          ? `${problemMessage(error)} The linter did not run.`
          : problemMessage(error),
      );
      setLintErrorCode(error instanceof DevApiError ? error.code : null);
    } finally {
      setLintBusy(false);
    }
  }

  /* ---- Playground ---- */

  async function toggleOptIn() {
    if (!orgId) return;
    const next = liveOptIn !== true;
    setOptInBusy(true);
    setOptInError(null);
    setOptInErrorCode(null);
    setOptInNote(null);
    try {
      const result = await setLiveTestOptIn(orgId, next);
      const enabled = typeof result.enabled === "boolean" ? result.enabled : next;
      setLiveOptIn(enabled);
      setOptInNote(
        enabled
          ? "Live test opt-in is now on for this organization."
          : "Live test opt-in is now off for this organization.",
      );
    } catch (error) {
      const code = error instanceof DevApiError ? error.code : null;
      setOptInErrorCode(code);
      const status = error instanceof DevApiError ? error.status : null;
      setOptInError(
        `${problemMessage(error)}${
          status === 403
            ? " Only an owner or admin can change this setting, and the service refused this request as sent."
            : ""
        }`,
      );
    } finally {
      setOptInBusy(false);
    }
  }

  async function runPlayground() {
    if (!orgId || !selectedSlug) return;
    setRunError(null);
    setRunErrorCode(null);
    setRunErrorHint(null);
    const trimmedTask = task.trim();
    if (!trimmedTask) {
      setRunError("Write a task for the playground to run.");
      setRunStatus("");
      return;
    }
    if (mode === "live-test" && !confirmLive) {
      setRunError(
        "Tick the confirmation checkbox above before running a live test.",
      );
      setRunStatus("");
      return;
    }
    setRunBusy(true);
    setRunStatus("Running playground run…");
    try {
      const created = await createPlaygroundRun(orgId, selectedSlug, {
        task: trimmedTask,
        mode,
        confirmLiveTest: mode === "live-test" ? true : undefined,
      });
      setLastCreated(created);
      setRunStatus(
        `Run ${created.runId} — ${created.status} (${created.mode ?? mode}).`,
      );
      if (mode === "live-test") {
        setConfirmLive(false);
      }
      await loadRuns(orgId);
      if (created.runId) {
        void loadRunDetail(orgId, created.runId);
      }
    } catch (error) {
      const code = error instanceof DevApiError ? error.code : null;
      setRunErrorCode(code);
      setRunErrorHint(code ? (playgroundHint(code) ?? null) : null);
      setRunError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No run was started.`
          : problemMessage(error),
      );
      setRunStatus("Run did not start.");
    } finally {
      setRunBusy(false);
    }
  }

  /* ---- Package ---- */

  async function buildPackage() {
    if (!orgId || !selectedSlug) return;
    setPackageBusy(true);
    setPackageError(null);
    setPackageErrorCode(null);
    try {
      const result = await packageAgent(orgId, selectedSlug);
      setPackageResult(result);
    } catch (error) {
      setPackageResult(null);
      setPackageError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No release candidate was built.`
          : problemMessage(error),
      );
      setPackageErrorCode(error instanceof DevApiError ? error.code : null);
    } finally {
      setPackageBusy(false);
    }
  }

  const selectedSummary = agents.find((agent) => agent.slug === selectedSlug);
  const previewName =
    agentDetail?.draft?.manifest?.name ?? selectedSummary?.name ?? selectedSlug;
  const previewState = agentDetail?.draft?.state ?? selectedSummary?.state ?? "";
  const previewVersion = agentDetail?.draft?.version ?? selectedSummary?.version ?? "";
  const isEditable = EDITABLE_STATES.has(previewState);

  const lintErrors = (lintFindings ?? []).filter((f) => f.severity === "error");
  const lintWarnings = (lintFindings ?? []).filter((f) => f.severity === "warning");
  const lintInfo = (lintFindings ?? []).filter(
    (f) => f.severity !== "error" && f.severity !== "warning",
  );
  const lintClean =
    lintFindings !== null && lintFindings.length === 0 && lintWidening.length === 0;

  const detailRun = runDetail?.run;
  const runEvents = runDetail?.events ?? [];

  if (!orgChecked) {
    return (
      <>
        <h1>Studio</h1>
        <p role="status">Loading studio…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Studio"
        description="Select or create an organization first. No organization is stored in this browser yet, so tools, linting, playground runs, and packaging cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Studio</h1>
          <p>
            Register the tools your agents may use, lint requested
            permissions against them, try the agent in the playground, and
            build a release candidate.
          </p>
        </div>
      </div>

      {/* Agent selector */}
      <section className="panel" aria-labelledby="studio-agent-title">
        <h2 id="studio-agent-title">Agent</h2>

        {agentsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Agent service not connected yet</p>
            <p>{agentsUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void initStudio(orgId)}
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
              onClick={() => void initStudio(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {agentsLoading ? <p role="status">Loading agents…</p> : null}

        {!agentsLoading && !agentsUnavailable && !agentsError && agents.length === 0 ? (
          <>
            <p className="field-note">
              No agents yet. Create an agent first, then come back to Studio
              to register its tools and test it.
            </p>
            <p>
              <a className="button button-primary" href="/agents/new">
                New agent
              </a>
            </p>
          </>
        ) : null}

        {agents.length > 0 ? (
          <div className="form-stack">
            <Select
              id="studio-agent"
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

            {selectedSlug ? (
              <div className="studio-selected-agent" role="status">
                <span>
                  <strong>{previewName}</strong> · version{" "}
                  <code>{previewVersion || "—"}</code>
                </span>
                {previewState ? (
                  <Badge tone={toneForState(previewState)}>
                    {stateLabel(previewState)}
                  </Badge>
                ) : null}
                {agentDetail?.draft ? (
                  isEditable ? (
                    <Badge tone="success">Editable draft</Badge>
                  ) : (
                    <Badge tone="warning">Not editable</Badge>
                  )
                ) : previewState ? (
                  isEditable ? (
                    <Badge tone="success">Editable draft</Badge>
                  ) : (
                    <Badge tone="warning">Not editable</Badge>
                  )
                ) : null}
                <a href={`/agents/${encodeURIComponent(selectedSlug)}`}>
                  Open in editor
                </a>
              </div>
            ) : (
              <p className="field-note">Select an agent to lint, test, and package it.</p>
            )}
            {detailLoading ? <p role="status">Loading agent…</p> : null}
            {detailError ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">Agent preview could not be loaded</p>
                <p>{detailError}</p>
                <Button
                  type="button"
                  variant="secondary"
                  size="large"
                  onClick={() => void loadAgentDetail(orgId, selectedSlug)}
                >
                  Try again
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {/* Tools */}
      <section className="panel" aria-labelledby="studio-tools-title">
        <h2 id="studio-tools-title">Tools</h2>
        <p>
          Tools registered for your organization. Agents should only request
          scopes that match a registered tool.
        </p>

        {toolsUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Tool service not connected yet</p>
            <p>{toolsUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadTools(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {toolSuccess ? (
          <p className="notice notice-success" role="status">
            {toolSuccess}
          </p>
        ) : null}

        {toolError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Tools could not be updated</p>
            <p>{toolError}</p>
            {toolErrorCode ? (
              <p className="field-note">
                Server code: <code>{toolErrorCode}</code>.
              </p>
            ) : null}
          </div>
        ) : null}

        {toolsLoading ? <p role="status">Loading tools…</p> : null}

        {!toolsLoading && !toolsUnavailable && tools.length === 0 ? (
          <p className="field-note">No tools registered yet.</p>
        ) : null}

        {tools.length > 0 ? (
          <ul className="studio-tool-list">
            {tools.map((tool) => {
              const enabled = tool.enabled !== false;
              return (
                <li key={tool.id} className="studio-tool-row">
                  <div className="studio-tool-main">
                    <span className="studio-tool-slug">{tool.slug}</span>{" "}
                    {tool.name ? <span>— {tool.name}</span> : null}{" "}
                    {tool.risk ? (
                      <Badge tone={toneForRisk(tool.risk)}>
                        {stateLabel(tool.risk)} risk
                      </Badge>
                    ) : null}{" "}
                    {enabled ? (
                      <Badge tone="success">Enabled</Badge>
                    ) : (
                      <Badge tone="neutral">Disabled</Badge>
                    )}
                    <div className="studio-tool-meta">
                      Endpoint host: {endpointHost(tool.endpointUrl)}
                      {tool.createdAt
                        ? ` · Registered ${formatDateTime(tool.createdAt)}`
                        : ""}
                    </div>
                    {tool.description ? (
                      <div className="studio-tool-meta">{tool.description}</div>
                    ) : null}
                    {tool.scopes.length > 0 ? (
                      <ul className="chip-list" aria-label={`Scopes for ${tool.slug}`}>
                        {tool.scopes.map((scope) => (
                          <li key={scope}>
                            <span className="studio-scope-chip">{scope}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className="studio-tool-meta">No scopes listed.</div>
                    )}
                  </div>
                  {enabled ? (
                    <Button
                      type="button"
                      variant="danger"
                      size="large"
                      loading={disableBusyId === tool.id}
                      aria-label={`Disable tool ${tool.slug}`}
                      onClick={() => void disableTool(tool)}
                    >
                      Disable tool
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}

        <form className="form-stack" onSubmit={registerTool} noValidate>
          <h3>Register a tool</h3>
          <TextField
            id="studio-tool-slug"
            label="Tool slug"
            required
            value={toolSlug}
            hint="Stable slug, for example weather-lookup."
            onChange={(event) => setToolSlug(event.target.value)}
          />
          <TextField
            id="studio-tool-name"
            label="Name"
            value={toolName}
            onChange={(event) => setToolName(event.target.value)}
          />
          <TextArea
            id="studio-tool-description"
            label="Description"
            rows={3}
            value={toolDescription}
            onChange={(event) => setToolDescription(event.target.value)}
          />
          <TextField
            id="studio-tool-scopes"
            label="Scopes (comma-separated)"
            value={toolScopes}
            hint="Separate scopes with commas, for example weather.read, weather.alerts."
            onChange={(event) => setToolScopes(event.target.value)}
          />
          <Select
            id="studio-tool-risk"
            label="Risk"
            value={toolRisk}
            onChange={(event) =>
              setToolRisk(event.target.value as OrgToolRisk)
            }
          >
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </Select>
          <TextField
            id="studio-tool-endpoint"
            label="Endpoint URL (optional)"
            type="url"
            inputMode="url"
            value={toolEndpoint}
            hint="Must be a public https URL; private/loopback endpoints are blocked."
            onChange={(event) => setToolEndpoint(event.target.value)}
          />
          <div className="release-actions-row">
            <Button type="submit" size="large" loading={toolBusy}>
              Register tool
            </Button>
          </div>
        </form>
      </section>

      {/* Scope lint */}
      <section className="panel" aria-labelledby="studio-lint-title">
        <h2 id="studio-lint-title">Scope lint</h2>
        <p>
          Checks the selected agent’s stored draft against your registered
          tools and flags permission changes compared with the previous
          version.
        </p>

        <div className="release-actions-row">
          <Button
            type="button"
            size="large"
            loading={lintBusy}
            disabled={!selectedSlug || lintBusy}
            onClick={() => void runLint()}
          >
            Run linter
          </Button>
          {!selectedSlug ? (
            <span className="field-note">Select an agent above first.</span>
          ) : null}
        </div>

        <p role="status" aria-live="polite" className="save-status">
          {lintBusy ? "Running linter…" : ""}
        </p>

        {lintError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Linter did not run</p>
            <p>{lintError}</p>
            {lintErrorCode ? (
              <p className="field-note">
                Server code: <code>{lintErrorCode}</code>.
              </p>
            ) : null}
          </div>
        ) : null}

        {lintClean ? (
          <p className="notice notice-success" role="status">
            No findings — permissions match your registered tools.
          </p>
        ) : null}

        {lintFindings !== null && lintErrors.length > 0 ? (
          <>
            <h3 className="studio-lint-group-title">Errors</h3>
            <ul className="studio-finding-list">
              {lintErrors.map((finding, index) => (
                <li key={`error-${index}`} className="studio-finding-row">
                  <Badge tone="danger">Error</Badge>
                  <div className="studio-finding-main">
                    <span className="studio-finding-code">{finding.code}</span>
                    <div>{finding.message}</div>
                    {finding.path ? (
                      <div className="studio-finding-meta">
                        Path: <code>{finding.path}</code>
                      </div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </>
        ) : null}

        {lintFindings !== null && lintWarnings.length > 0 ? (
          <>
            <h3 className="studio-lint-group-title">Warnings</h3>
            <ul className="studio-finding-list">
              {lintWarnings.map((finding, index) => (
                <li key={`warning-${index}`} className="studio-finding-row">
                  <Badge tone="warning">Warning</Badge>
                  <div className="studio-finding-main">
                    <span className="studio-finding-code">{finding.code}</span>
                    <div>{finding.message}</div>
                    {finding.path ? (
                      <div className="studio-finding-meta">
                        Path: <code>{finding.path}</code>
                      </div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </>
        ) : null}

        {lintFindings !== null && lintInfo.length > 0 ? (
          <>
            <h3 className="studio-lint-group-title">Information</h3>
            <ul className="studio-finding-list">
              {lintInfo.map((finding, index) => (
                <li key={`info-${index}`} className="studio-finding-row">
                  <Badge tone={toneForSeverity(finding.severity)}>
                    {stateLabel(finding.severity)}
                  </Badge>
                  <div className="studio-finding-main">
                    <span className="studio-finding-code">{finding.code}</span>
                    <div>{finding.message}</div>
                    {finding.path ? (
                      <div className="studio-finding-meta">
                        Path: <code>{finding.path}</code>
                      </div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </>
        ) : null}

        {lintWidening.length > 0 ? (
          <>
            <h3 className="studio-lint-group-title">
              Permission changes vs previous version
            </h3>
            <ul className="studio-finding-list">
              {lintWidening.map((finding, index) => (
                <li key={`widening-${index}`} className="studio-finding-row">
                  <Badge tone="warning">Permission change</Badge>
                  <div className="studio-finding-main">
                    <span className="studio-finding-code">
                      {humanizeCode(finding.code)}
                    </span>{" "}
                    <span className="studio-finding-meta">
                      (<code>{finding.code}</code>)
                    </span>
                    <div>{finding.message}</div>
                    {finding.path ? (
                      <div className="studio-finding-meta">
                        Path: <code>{finding.path}</code>
                      </div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>

      {/* Playground */}
      <section className="panel" aria-labelledby="studio-playground-title">
        <h2 id="studio-playground-title">Playground</h2>
        <p>
          Run the selected agent once with a task. Dry-run records what would
          happen without real model or tool calls; live test runs the
          published version for real.
        </p>

        <DesktopAvailabilityCard />

        <div className="form-stack">
          <TextArea
            id="studio-task"
            label="Task"
            required
            rows={4}
            value={task}
            onChange={(event) => setTask(event.target.value)}
          />
          <Select
            id="studio-mode"
            label="Mode"
            value={mode}
            onChange={(event) => {
              const nextMode = event.target.value as PlaygroundMode;
              setMode(nextMode);
              if (nextMode !== "live-test") {
                setConfirmLive(false);
              }
            }}
          >
            <option value="dry-run">
              Dry-run (recorded, no real tool/model calls)
            </option>
            <option value="live-test">Live test (real calls, may cost)</option>
          </Select>

          {mode === "live-test" ? (
            <div className="studio-warning-panel">
              <h3>Live test warning</h3>
              <p>
                Live test uses the published version with real model and tool
                calls and may incur cost. It needs organization opt-in and
                your confirmation below.
              </p>

              <p className="field-note" role="status" aria-live="polite">
                {optInNote ??
                  (liveOptIn === true
                    ? "Live test opt-in is on for this organization (confirmed when you changed it above)."
                    : liveOptIn === false
                      ? "Live test opt-in is off for this organization (confirmed when you changed it above)."
                      : "Live test opt-in status is not known yet — there is no status endpoint in this build. Turning it on needs an owner or admin role.")}
              </p>

              {optInError ? (
                <div className="banner banner-danger" role="alert">
                  <p className="banner-title">Live test opt-in was refused</p>
                  <p>{optInError}</p>
                  {optInErrorCode ? (
                    <p className="field-note">
                      Server code: <code>{optInErrorCode}</code>.
                    </p>
                  ) : null}
                </div>
              ) : null}

              <div className="studio-optin-row">
                <Button
                  type="button"
                  variant="secondary"
                  size="large"
                  loading={optInBusy}
                  aria-pressed={liveOptIn === true}
                  onClick={() => void toggleOptIn()}
                >
                  {liveOptIn === true
                    ? "Turn off live test opt-in"
                    : "Enable live test opt-in"}
                </Button>
              </div>

              <Checkbox
                id="studio-live-confirm"
                label="I understand live test runs the published version with real model/tool calls and may incur cost"
                checked={confirmLive}
                hint="You must tick this before a live test can run."
                onChange={(event) => setConfirmLive(event.target.checked)}
              />
            </div>
          ) : null}

          <p role="status" aria-live="polite" className="save-status">
            {runStatus}
          </p>

          {runError ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">Playground run did not start</p>
              <p>{runError}</p>
              {runErrorHint ? <p>{runErrorHint}</p> : null}
              {runErrorCode ? (
                <p className="field-note">
                  Server code: <code>{runErrorCode}</code>.
                </p>
              ) : null}
            </div>
          ) : null}

          {lastCreated && lastCreated.output !== undefined ? (
            <details className="studio-details">
              <summary>Run output</summary>
              <pre className="studio-detail-pre">
                {prettyJson(lastCreated.output)}
              </pre>
            </details>
          ) : null}

          <div className="release-actions-row">
            <Button
              type="button"
              size="large"
              loading={runBusy}
              disabled={
                !selectedSlug ||
                runBusy ||
                (mode === "live-test" && !confirmLive)
              }
              onClick={() => void runPlayground()}
            >
              Run playground
            </Button>
            {!selectedSlug ? (
              <span className="field-note">Select an agent above first.</span>
            ) : mode === "live-test" && !confirmLive ? (
              <span className="field-note">
                Tick the confirmation checkbox to enable a live test run.
              </span>
            ) : null}
          </div>

          <h3>Recent runs</h3>

          {runsUnavailable ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">Playground service not connected yet</p>
              <p>{runsUnavailable}</p>
              <Button
                type="button"
                variant="secondary"
                size="large"
                onClick={() => void loadRuns(orgId)}
              >
                Try again
              </Button>
            </div>
          ) : null}

          {runsError ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">Playground runs could not be loaded</p>
              <p>{runsError}</p>
              <Button
                type="button"
                variant="secondary"
                size="large"
                onClick={() => void loadRuns(orgId)}
              >
                Try again
              </Button>
            </div>
          ) : null}

          {runsLoading ? <p role="status">Loading playground runs…</p> : null}

          {!runsLoading && !runsUnavailable && !runsError && runs.length === 0 ? (
            <p className="field-note">No playground runs yet.</p>
          ) : null}

          {runs.length > 0 ? (
            <div className="studio-run-list" role="list" aria-label="Recent playground runs">
              {runs.map((run) => {
                const selected = run.id === selectedRunId;
                return (
                  <button
                    key={run.id}
                    type="button"
                    role="listitem"
                    className="studio-run-button"
                    aria-current={selected ? true : undefined}
                    onClick={() =>
                      void loadRunDetail(orgId, run.id)
                    }
                  >
                    <span className="studio-run-main">
                      <span className="studio-run-task">
                        {run.task || "Playground run"}
                        {selected ? (
                          <span className="visually-hidden"> (selected)</span>
                        ) : null}
                      </span>
                      <span className="studio-run-meta">
                        <code>{run.id}</code>
                        {run.agentSlug ? ` · ${run.agentSlug}` : ""}
                        {run.version ? ` · version ${run.version}` : ""} ·
                        created {formatDateTime(run.createdAt)}
                        {typeof run.costMinor === "number"
                          ? ` · cost ${run.costMinor} minor units`
                          : ""}
                      </span>
                    </span>
                    <span className="studio-run-badges">
                      <Badge tone={toneForRunStatus(run.status)}>
                        {stateLabel(run.status)}
                      </Badge>
                      <Badge tone={run.mode === "live-test" ? "warning" : "info"}>
                        {modeLabel(run.mode)}
                      </Badge>
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}

          <div className="release-actions-row">
            <Button
              type="button"
              variant="secondary"
              size="large"
              loading={runsLoading}
              onClick={() => void loadRuns(orgId)}
            >
              Refresh runs
            </Button>
          </div>

          <h3>Run details</h3>

          {runDetailBusy ? <p role="status">Loading run details…</p> : null}

          {runDetailError ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">Run details could not be loaded</p>
              <p>{runDetailError}</p>
            </div>
          ) : null}

          {!runDetailBusy && !runDetailError && !detailRun ? (
            <p className="field-note">Select a run above to see its details.</p>
          ) : null}

          {detailRun ? (
            <>
              <p className="studio-selected-agent">
                <Badge tone={toneForRunStatus(detailRun.status)}>
                  {stateLabel(detailRun.status)}
                </Badge>
                <Badge tone={detailRun.mode === "live-test" ? "warning" : "info"}>
                  {modeLabel(detailRun.mode)}
                </Badge>
                {detailRun.mode === "dry-run" ? (
                  <Badge tone="info">
                    Recorded dry-run — no real calls were made
                  </Badge>
                ) : null}
              </p>
              <p className="field-note">
                Run <code>{detailRun.id}</code>
                {detailRun.agentSlug ? ` · ${detailRun.agentSlug}` : ""}
                {detailRun.version ? ` · version ${detailRun.version}` : ""} ·
                created {formatDateTime(detailRun.createdAt)}
                {detailRun.finishedAt
                  ? ` · finished ${formatDateTime(detailRun.finishedAt)}`
                  : ""}
              </p>
              {detailRun.task ? <p>{detailRun.task}</p> : null}
              {typeof detailRun.costMinor === "number" ? (
                <p>
                  Cost: <code>{detailRun.costMinor}</code> minor units
                </p>
              ) : null}

              {detailRun.output !== undefined ? (
                <details className="studio-details">
                  <summary>Output</summary>
                  <pre className="studio-detail-pre">
                    {prettyJson(detailRun.output)}
                  </pre>
                </details>
              ) : null}

              <h4>Snapshot</h4>
              {runDetail?.snapshot === undefined ||
              runDetail?.snapshot === null ? (
                <p className="field-note">No snapshot was returned for this run.</p>
              ) : (
                <pre className="studio-detail-pre">
                  {prettyJson(runDetail.snapshot)}
                </pre>
              )}

              <h4>Events</h4>
              {runEvents.length === 0 ? (
                <p className="field-note">No events were returned for this run.</p>
              ) : (
                <ol className="studio-event-list">
                  {runEvents.map((event, index) => {
                    const type = eventTypeOf(event);
                    const text = eventTextOf(event);
                    const payload = eventPayloadOf(event);
                    const created = eventCreatedOf(event);
                    const record = asRecord(event);
                    const rawId = record["id"];
                    const key =
                      typeof rawId === "string" || typeof rawId === "number"
                        ? String(rawId)
                        : `${type}-${index}`;
                    return (
                      <li key={key} className="studio-event-row">
                        <Badge
                          tone={
                            type.toLowerCase().includes("error") ||
                            type.toLowerCase().includes("fail")
                              ? "danger"
                              : "neutral"
                          }
                        >
                          {humanizeCode(type)}
                        </Badge>
                        <div className="studio-event-main">
                          <span className="studio-tool-slug">{type}</span>
                          {text ? <div>{text}</div> : null}
                          {created ? (
                            <div className="studio-event-meta">
                              {formatDateTime(created)}
                            </div>
                          ) : null}
                          {payload !== undefined ? (
                            <details className="studio-details">
                              <summary>Payload</summary>
                              <pre className="studio-event-payload-pre">
                                {prettyJson(payload)}
                              </pre>
                            </details>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ol>
              )}
            </>
          ) : null}
        </div>
      </section>

      {/* Package */}
      <section className="panel" aria-labelledby="studio-package-title">
        <h2 id="studio-package-title">Package</h2>
        <p>
          Builds a release candidate for the selected agent without signing
          or submitting it.
        </p>
        <p className="field-note">
          Signing and submission happen in Releases (D3) — your private key
          never enters this browser.
        </p>

        <div className="release-actions-row">
          <Button
            type="button"
            size="large"
            loading={packageBusy}
            disabled={!selectedSlug || packageBusy}
            onClick={() => void buildPackage()}
          >
            Build release candidate
          </Button>
          {!selectedSlug ? (
            <span className="field-note">Select an agent above first.</span>
          ) : null}
        </div>

        <p role="status" aria-live="polite" className="save-status">
          {packageBusy ? "Building release candidate…" : ""}
        </p>

        {packageError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Release candidate was not built</p>
            <p>{packageError}</p>
            {packageErrorCode ? (
              <p className="field-note">
                Server code: <code>{packageErrorCode}</code>.
              </p>
            ) : null}
          </div>
        ) : null}

        {packageResult ? (
          <div aria-live="polite">
            {packageResult.submitted ? (
              <p className="notice notice-success" role="status">
                Packaged and submitted
                {packageResult.contentHash
                  ? ` · content hash ${packageResult.contentHash}`
                  : ""}
                .
              </p>
            ) : (
              <p className="notice notice-success" role="status">
                Release candidate built (not submitted).
              </p>
            )}

            {packageResult.contentHash ? (
              <p>
                Content hash:{" "}
                <code className="release-hash">{packageResult.contentHash}</code>
              </p>
            ) : null}

            {typeof packageResult.instructions === "string" ? (
              <p>{packageResult.instructions}</p>
            ) : Array.isArray(packageResult.instructions) ? (
              <ul className="instruction-list">
                {packageResult.instructions.map((entry, index) => (
                  <li key={index}>
                    {typeof entry === "string" ? entry : prettyJson(entry)}
                  </li>
                ))}
              </ul>
            ) : packageResult.instructions !== undefined ? (
              <pre className="studio-detail-pre">
                {prettyJson(packageResult.instructions)}
              </pre>
            ) : (
              <p className="field-note">No instructions were returned.</p>
            )}

            {packageResult.release !== undefined ? (
              <details className="studio-details">
                <summary>Submitted release</summary>
                <pre className="studio-detail-pre">
                  {prettyJson(packageResult.release)}
                </pre>
              </details>
            ) : null}

            <details className="studio-details">
              <summary>Manifest JSON</summary>
              {packageResult.manifest !== undefined ? (
                <pre className="studio-detail-pre">
                  {prettyJson(packageResult.manifest)}
                </pre>
              ) : (
                <p className="field-note">No manifest was returned.</p>
              )}
            </details>
          </div>
        ) : null}
      </section>
    </>
  );
}
