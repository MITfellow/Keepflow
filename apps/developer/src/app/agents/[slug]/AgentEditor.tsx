"use client";

/**
 * /agents/[slug] (D2) listing-draft editor.
 *
 * Loads GET /dev/v1/organizations/{orgId}/agents/{slug}; the form is bound
 * to a copy of draft.manifest. Every change commits to that copy, syncs the
 * raw-JSON textarea, and schedules an autosave (debounced 1200ms) via
 * PUT .../versions/{version} {manifest, baseContentHash}.
 *  - 409 draft_conflict -> banner + Reload (refetch, discard local edits)
 *  - 409 version_immutable -> banner + Reload; editing locks
 *  - 422 -> issue list (path + message, issue code), autosave pauses
 * Editing the JSON textarea parses on blur; invalid JSON shows an error
 * and is never saved. If the draft state is not draft/changes_requested
 * the form is read-only and autosave is disabled.
 */

import { useEffect, useRef, useState } from "react";
import { Badge, Button, Select, TextArea, TextField } from "@agentstore/ui";
import type { StatusTone } from "@agentstore/ui";
import {
  DevApiError,
  createPreviewToken,
  getOrgAgent,
  isUnavailableError,
  problemMessage,
  readStoredOrgId,
  revokePreviewToken,
  saveOrgDraft,
  type AgentManifest,
  type OrgAgentDetail,
  type PreviewTokenCreated,
  type ProblemField,
} from "@/lib/devApi";
import { EmptyState } from "@/components/EmptyState";

/** Pricing models mirror @agentstore/contracts PricingModelSchema. */
const PRICING_MODELS = [
  { value: "free", label: "Free" },
  { value: "per_run", label: "Per run" },
  { value: "subscription", label: "Subscription" },
  { value: "usage", label: "Usage-based" },
] as const;

const EDITABLE_STATES = new Set(["draft", "changes_requested"]);
const AUTOSAVE_MS = 1200;

type SaveStatus = "saved" | "unsaved" | "saving" | "conflict";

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

function mStr(manifest: AgentManifest, key: string): string {
  const value = manifest[key];
  return typeof value === "string" ? value : "";
}

function mStrArr(manifest: AgentManifest, key: string): string[] {
  const value = manifest[key];
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function parseComma(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function parseLines(value: string): string[] {
  return value
    .split("\n")
    .map((part) => part.trim())
    .filter(Boolean);
}

function formatUpdated(value?: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

interface TokenInfo {
  id: string;
  token: string;
  expiresAt: string;
}

export function AgentEditor({ slug }: { slug: string }) {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);
  const [detail, setDetail] = useState<OrgAgentDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [manifest, setManifest] = useState<AgentManifest>({});
  const [jsonText, setJsonText] = useState("");
  const [jsonError, setJsonError] = useState<string | undefined>(undefined);

  const [nameS, setNameS] = useState("");
  const [taglineS, setTaglineS] = useState("");
  const [descriptionS, setDescriptionS] = useState("");
  const [categoriesS, setCategoriesS] = useState("");
  const [canDoS, setCanDoS] = useState("");
  const [limitationsS, setLimitationsS] = useState("");
  const [languagesS, setLanguagesS] = useState("");
  const [supportUrlS, setSupportUrlS] = useState("");
  const [privacyUrlS, setPrivacyUrlS] = useState("");
  const [termsUrlS, setTermsUrlS] = useState("");
  const [statusUrlS, setStatusUrlS] = useState("");
  const [pricingModelS, setPricingModelS] = useState("free");
  const [pricingDisplayS, setPricingDisplayS] = useState("");

  const [saveStatus, setSaveStatus] = useState<SaveStatus>("saved");
  const [conflictKind, setConflictKind] = useState<"draft" | "immutable" | null>(
    null,
  );
  const [issues, setIssues] = useState<ProblemField[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [tokenInfo, setTokenInfo] = useState<TokenInfo | null>(null);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [tokenRevoked, setTokenRevoked] = useState(false);
  const [copyNote, setCopyNote] = useState<string | null>(null);

  const manifestRef = useRef<AgentManifest>({});
  const baseHashRef = useRef("");
  const draftVersionRef = useRef("");
  const lastSavedRef = useRef("");
  const timerRef = useRef<number | undefined>(undefined);
  const savingRef = useRef(false);

  const draftState = detail?.draft?.state ?? "";
  const editable =
    Boolean(detail?.draft) && EDITABLE_STATES.has(draftState) && !conflictKind;

  function syncFieldStates(next: AgentManifest) {
    setNameS(mStr(next, "name"));
    setTaglineS(mStr(next, "tagline"));
    setDescriptionS(mStr(next, "description"));
    setCategoriesS(mStrArr(next, "categories").join(", "));
    setCanDoS(mStrArr(next, "canDo").join("\n"));
    setLimitationsS(mStrArr(next, "limitations").join("\n"));
    setLanguagesS(mStrArr(next, "languages").join(", "));
    setSupportUrlS(mStr(next, "supportUrl"));
    setPrivacyUrlS(mStr(next, "privacyUrl"));
    setTermsUrlS(mStr(next, "termsUrl"));
    setStatusUrlS(mStr(next, "statusUrl"));
    const pricing =
      next.pricing !== null && typeof next.pricing === "object"
        ? next.pricing
        : {};
    setPricingModelS(
      typeof pricing.model === "string" && pricing.model ? pricing.model : "free",
    );
    setPricingDisplayS(
      typeof pricing.displayText === "string" ? pricing.displayText : "",
    );
  }

  function applyDetail(next: OrgAgentDetail) {
    setDetail(next);
    setUnavailable(null);
    setNotFound(false);
    setLoadError(null);
    setConflictKind(null);
    setIssues([]);
    setSaveError(null);
    setSaveStatus("saved");
    setJsonError(undefined);
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    const draftManifest = next.draft?.manifest ?? {};
    manifestRef.current = draftManifest;
    setManifest(draftManifest);
    setJsonText(JSON.stringify(draftManifest, null, 2));
    syncFieldStates(draftManifest);
    baseHashRef.current = next.draft?.contentHash ?? "";
    draftVersionRef.current = next.draft?.version ?? "";
    lastSavedRef.current = JSON.stringify(draftManifest);
  }

  async function loadDetail(id: string) {
    setLoading(true);
    try {
      const result = await getOrgAgent(id, slug);
      applyDetail(result);
    } catch (error) {
      setDetail(null);
      if (error instanceof DevApiError && error.status === 404) {
        setNotFound(true);
        setUnavailable(null);
        setLoadError(null);
      } else if (isUnavailableError(error)) {
        setUnavailable(
          `${problemMessage(error)} This agent could not be loaded.`,
        );
        setNotFound(false);
        setLoadError(null);
      } else {
        setLoadError(problemMessage(error));
        setNotFound(false);
        setUnavailable(null);
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void loadDetail(stored);
    }
    // Mount-only read; slug is a route param and never changes in place.
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  function scheduleAutosave() {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      void persistSave();
    }, AUTOSAVE_MS);
  }

  async function persistSave() {
    if (!orgId || savingRef.current || !editable) return;
    const snapshot = manifestRef.current;
    if (JSON.stringify(snapshot) === lastSavedRef.current) {
      setSaveStatus("saved");
      return;
    }
    savingRef.current = true;
    setSaveStatus("saving");
    setSaveError(null);
    try {
      const result = await saveOrgDraft(
        orgId,
        slug,
        draftVersionRef.current,
        snapshot,
        baseHashRef.current,
      );
      baseHashRef.current = result.contentHash;
      lastSavedRef.current = JSON.stringify(snapshot);
      setIssues([]);
      if (JSON.stringify(manifestRef.current) === lastSavedRef.current) {
        setSaveStatus("saved");
      } else {
        // Edited again while saving: save the newest copy after debounce.
        setSaveStatus("unsaved");
        scheduleAutosave();
      }
    } catch (error) {
      if (error instanceof DevApiError && error.status === 409) {
        if (error.code === "version_immutable") {
          setConflictKind("immutable");
        } else {
          setConflictKind("draft");
        }
        setSaveStatus("conflict");
      } else if (
        error instanceof DevApiError &&
        error.status === 422 &&
        error.fields.length > 0
      ) {
        setIssues(error.fields);
        setSaveStatus("unsaved");
        setSaveError(
          "The service reported problems with this draft. Fix them below, then edit any field to try saving again.",
        );
      } else if (isUnavailableError(error)) {
        setSaveStatus("unsaved");
        setSaveError(
          `${problemMessage(error)} Your changes are still shown here but were not saved. Edit a field to try saving again.`,
        );
      } else {
        setSaveStatus("unsaved");
        setSaveError(problemMessage(error));
      }
    } finally {
      savingRef.current = false;
    }
  }

  function commitManifest(next: AgentManifest, opts?: { fromJson?: boolean }) {
    manifestRef.current = next;
    setManifest(next);
    if (!opts?.fromJson) {
      setJsonText(JSON.stringify(next, null, 2));
    }
    setJsonError(undefined);
    setSaveError(null);
    if (!editable) return;
    if (JSON.stringify(next) === lastSavedRef.current) {
      setSaveStatus("saved");
      return;
    }
    setSaveStatus("unsaved");
    scheduleAutosave();
  }

  function setField(key: string, value: string | string[]) {
    commitManifest({ ...manifestRef.current, [key]: value });
  }

  function setPricing(patch: { model?: string; displayText?: string }) {
    const current =
      manifestRef.current.pricing !== null &&
      typeof manifestRef.current.pricing === "object"
        ? manifestRef.current.pricing
        : {};
    commitManifest({
      ...manifestRef.current,
      pricing: { ...current, ...patch },
    });
  }

  function onJsonChange(value: string) {
    setJsonText(value);
    // Pause autosave while the JSON box is being edited; blur commits it.
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  }

  function onJsonBlur() {
    const trimmed = jsonText.trim();
    if (trimmed === JSON.stringify(manifestRef.current, null, 2)) {
      setJsonError(undefined);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch (error) {
      setJsonError(
        `Invalid JSON: ${error instanceof Error ? error.message : "could not parse"}. This JSON was not applied or saved.`,
      );
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      setJsonError("JSON must be an object. This JSON was not applied or saved.");
      return;
    }
    const next = parsed as AgentManifest;
    setJsonError(undefined);
    syncFieldStates(next);
    commitManifest(next, { fromJson: true });
  }

  async function createPreviewLink() {
    if (!orgId) return;
    setTokenBusy(true);
    setTokenError(null);
    setTokenRevoked(false);
    setCopyNote(null);
    try {
      const created: PreviewTokenCreated = await createPreviewToken(
        orgId,
        slug,
        draftVersionRef.current || undefined,
      );
      setTokenInfo({
        id: created.id,
        token: created.token,
        expiresAt: created.expiresAt,
      });
    } catch (error) {
      setTokenError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No preview link was created.`
          : problemMessage(error),
      );
    } finally {
      setTokenBusy(false);
    }
  }

  async function revokePreviewLink() {
    if (!orgId || !tokenInfo) return;
    setTokenBusy(true);
    setTokenError(null);
    try {
      await revokePreviewToken(orgId, slug, tokenInfo.id);
      setTokenInfo(null);
      setTokenRevoked(true);
    } catch (error) {
      setTokenError(problemMessage(error));
    } finally {
      setTokenBusy(false);
    }
  }

  async function copyPreviewLink() {
    if (!tokenInfo || typeof window === "undefined") return;
    const url = `${window.location.origin}/preview/${tokenInfo.token}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopyNote("Link copied.");
    } catch {
      setCopyNote("Copy failed. Select the link text above to copy it manually.");
    }
  }

  const saveStatusText =
    saveStatus === "saving"
      ? "Saving your changes…"
      : saveStatus === "saved"
        ? "All changes saved"
        : saveStatus === "conflict"
          ? "Not saved — there is a conflict. Reload below to see the latest version; your unsaved edits will be discarded."
          : "Unsaved changes — autosave runs when you stop typing. Leave the JSON box to apply it.";

  const previewPath = tokenInfo ? `/preview/${tokenInfo.token}` : null;
  const previewAbsolute =
    tokenInfo && typeof window !== "undefined"
      ? `${window.location.origin}${previewPath}`
      : previewPath;

  if (!orgChecked) {
    return (
      <>
        <h1>{slug}</h1>
        <p role="status">Loading agent…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Agent"
        description="Select or create an organization first. No organization is stored in this browser yet, so this agent cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  return (
    <>
      <p>
        <a href="/agents">Back to agents</a>
      </p>
      <h1>{nameS.trim() || slug}</h1>
      {detail?.draft ? (
        <p>
          Version <code>{detail.draft.version}</code>{" "}
          <Badge tone={toneForState(detail.draft.state)}>
            {stateLabel(detail.draft.state)}
          </Badge>
        </p>
      ) : detail ? (
        <p>No editable draft was returned for this agent.</p>
      ) : null}
      <p
        className={`save-status editor-save-status editor-save-status--${saveStatus}`}
        role="status"
      >
        {saveStatusText}
      </p>

      {loading ? <p role="status">Loading agent…</p> : null}

      {unavailable ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Agent service not connected yet</p>
          <p>{unavailable}</p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => void loadDetail(orgId)}
          >
            Try again
          </Button>
        </div>
      ) : null}

      {notFound ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Agent not found</p>
          <p>
            This agent could not be found for your organization, or the
            service is not connected yet. Check the address, then try again.
          </p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => void loadDetail(orgId)}
          >
            Try again
          </Button>
        </div>
      ) : null}

      {loadError ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Agent could not be loaded</p>
          <p>{loadError}</p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => void loadDetail(orgId)}
          >
            Try again
          </Button>
        </div>
      ) : null}

      {conflictKind === "draft" ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Draft conflict</p>
          <p>
            Someone else saved this draft since you loaded it. Your local
            edits have not been saved. Reload to see the latest draft —
            your unsaved edits will be discarded.
          </p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => void loadDetail(orgId)}
          >
            Reload latest draft
          </Button>
        </div>
      ) : null}

      {conflictKind === "immutable" ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">This version is immutable</p>
          <p>
            Published versions cannot be changed. Your edits were not saved.
            Reload to see the saved version.
          </p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => void loadDetail(orgId)}
          >
            Reload saved version
          </Button>
        </div>
      ) : null}

      {saveStatus !== "conflict" && issues.length > 0 ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Fix these problems to save</p>
          {saveError ? <p>{saveError}</p> : null}
          <ul className="field-issues">
            {issues.map((field, index) => (
              <li key={`${field.path}-${index}`}>
                <code>{field.path || "manifest"}</code>:{" "}
                {field.message ?? field.issue ?? "Check this field."}
                {field.message && field.issue ? ` (${field.issue})` : null}
              </li>
            ))}
          </ul>
        </div>
      ) : saveError ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Saving failed</p>
          <p>{saveError}</p>
        </div>
      ) : null}

      {detail && !editable && !conflictKind ? (
        <p className="notice" role="status">
          This version is read-only (state: {stateLabel(draftState) || "unknown"}).
          Editing and autosave are disabled. Create a new version to make
          changes.
        </p>
      ) : null}

      {detail ? (
        <div className="editor-layout">
          <section
            className="panel editor-form-panel"
            aria-labelledby="editor-form-title"
          >
            <h2 id="editor-form-title">Listing draft</h2>
            <form
              className="form-stack editor-form"
              onSubmit={(e) => e.preventDefault()}
              noValidate
            >
              <TextField
                id="manifest-name"
                label="Name"
                required
                disabled={!editable}
                value={nameS}
                onChange={(e) => {
                  setNameS(e.target.value);
                  setField("name", e.target.value);
                }}
              />
              <TextField
                id="manifest-tagline"
                label="Tagline"
                disabled={!editable}
                value={taglineS}
                onChange={(e) => {
                  setTaglineS(e.target.value);
                  setField("tagline", e.target.value);
                }}
              />
              <TextArea
                id="manifest-description"
                label="Description"
                disabled={!editable}
                rows={5}
                value={descriptionS}
                onChange={(e) => {
                  setDescriptionS(e.target.value);
                  setField("description", e.target.value);
                }}
              />
              <TextField
                id="manifest-categories"
                label="Categories (comma-separated)"
                disabled={!editable}
                value={categoriesS}
                hint="Separate categories with commas, for example productivity, research."
                onChange={(e) => {
                  setCategoriesS(e.target.value);
                  setField("categories", parseComma(e.target.value));
                }}
              />
              <TextArea
                id="manifest-cando"
                label="What it can do (one per line)"
                disabled={!editable}
                rows={5}
                value={canDoS}
                hint="One capability per line."
                onChange={(e) => {
                  setCanDoS(e.target.value);
                  setField("canDo", parseLines(e.target.value));
                }}
              />
              <TextArea
                id="manifest-limitations"
                label="Limitations (one per line)"
                disabled={!editable}
                rows={4}
                value={limitationsS}
                hint="One limitation per line."
                onChange={(e) => {
                  setLimitationsS(e.target.value);
                  setField("limitations", parseLines(e.target.value));
                }}
              />
              <TextField
                id="manifest-languages"
                label="Languages (comma-separated)"
                disabled={!editable}
                value={languagesS}
                hint="For example en, es, fr."
                onChange={(e) => {
                  setLanguagesS(e.target.value);
                  setField("languages", parseComma(e.target.value));
                }}
              />
              <TextField
                id="manifest-support-url"
                label="Support URL"
                type="url"
                inputMode="url"
                disabled={!editable}
                value={supportUrlS}
                onChange={(e) => {
                  setSupportUrlS(e.target.value);
                  setField("supportUrl", e.target.value);
                }}
              />
              <TextField
                id="manifest-privacy-url"
                label="Privacy URL"
                type="url"
                inputMode="url"
                disabled={!editable}
                value={privacyUrlS}
                onChange={(e) => {
                  setPrivacyUrlS(e.target.value);
                  setField("privacyUrl", e.target.value);
                }}
              />
              <TextField
                id="manifest-terms-url"
                label="Terms URL"
                type="url"
                inputMode="url"
                disabled={!editable}
                value={termsUrlS}
                onChange={(e) => {
                  setTermsUrlS(e.target.value);
                  setField("termsUrl", e.target.value);
                }}
              />
              <TextField
                id="manifest-status-url"
                label="Status URL"
                type="url"
                inputMode="url"
                disabled={!editable}
                value={statusUrlS}
                onChange={(e) => {
                  setStatusUrlS(e.target.value);
                  setField("statusUrl", e.target.value);
                }}
              />
              <Select
                id="manifest-pricing-model"
                label="Pricing model"
                disabled={!editable}
                value={pricingModelS}
                onChange={(e) => {
                  setPricingModelS(e.target.value);
                  setPricing({ model: e.target.value });
                }}
              >
                {PRICING_MODELS.map((model) => (
                  <option key={model.value} value={model.value}>
                    {model.label}
                  </option>
                ))}
              </Select>
              <TextField
                id="manifest-pricing-display"
                label="Pricing display text"
                disabled={!editable}
                value={pricingDisplayS}
                hint="Plain text shown to buyers, for example Free or $2 per run."
                onChange={(e) => {
                  setPricingDisplayS(e.target.value);
                  setPricing({ displayText: e.target.value });
                }}
              />
            </form>

            <h2>Versions</h2>
            {detail.versions.length > 0 ? (
              <ul className="editor-version-list">
                {detail.versions.map((entry) => (
                  <li key={entry.version}>
                    <code>{entry.version}</code>{" "}
                    <Badge tone={toneForState(entry.state)}>
                      {stateLabel(entry.state)}
                    </Badge>
                    {detail.draft &&
                    entry.version === detail.draft.version ? (
                      <span> (the version you are editing)</span>
                    ) : null}{" "}
                    · updated {formatUpdated(entry.updatedAt)}
                  </li>
                ))}
              </ul>
            ) : (
              <p>No versions were returned.</p>
            )}
          </section>

          <div className="editor-side">
            <section
              className="panel editor-json-panel"
              aria-labelledby="editor-json-title"
            >
              <h2 id="editor-json-title">Raw JSON</h2>
              <p className="field-note">
                The whole manifest. Edits here are parsed when you leave the
                box and then saved like form edits. Fields not shown in the
                form (permissions, data handling, and so on) live here.
              </p>
              <TextArea
                id="manifest-json"
                label="Manifest JSON"
                className="json-textarea"
                disabled={!editable}
                rows={18}
                value={jsonText}
                error={jsonError}
                onChange={(e) => onJsonChange(e.target.value)}
                onBlur={onJsonBlur}
              />
            </section>

            <section
              className="panel editor-preview-panel"
              aria-labelledby="preview-panel-title"
            >
              <h2 id="preview-panel-title">Preview link</h2>
              <p className="field-note">
                Creates a short-lived link (up to 15 minutes) showing this
                listing draft exactly as buyers would see it. Anyone with
                the link can open it until it expires or you revoke it.
              </p>
              {tokenError ? (
                <div className="banner banner-danger" role="alert">
                  <p className="banner-title">Preview link failed</p>
                  <p>{tokenError}</p>
                </div>
              ) : null}
              {tokenRevoked ? (
                <p className="notice notice-success" role="status">
                  Preview link revoked. It no longer opens.
                </p>
              ) : null}
              {tokenInfo && previewPath ? (
                <>
                  <p>
                    Preview link (expires{" "}
                    {formatUpdated(tokenInfo.expiresAt)}):
                  </p>
                  <p className="record-block">
                    <a className="preview-link" href={previewPath}>
                      {previewAbsolute}
                    </a>
                  </p>
                  <div className="join-actions">
                    <Button
                      type="button"
                      variant="secondary"
                      size="large"
                      loading={tokenBusy}
                      onClick={() => void copyPreviewLink()}
                    >
                      Copy link
                    </Button>
                    <Button
                      type="button"
                      variant="danger"
                      size="large"
                      loading={tokenBusy}
                      onClick={() => void revokePreviewLink()}
                    >
                      Revoke link
                    </Button>
                  </div>
                  {copyNote ? (
                    <p className="field-note" role="status">
                      {copyNote}
                    </p>
                  ) : null}
                </>
              ) : (
                <Button
                  type="button"
                  size="large"
                  loading={tokenBusy}
                  onClick={() => void createPreviewLink()}
                >
                  Create preview link
                </Button>
              )}
            </section>

            <section
              className="panel editor-current-panel"
              aria-labelledby="editor-state-title"
            >
              <h2 id="editor-state-title">Current manifest</h2>
              <span className="visually-hidden">
                Manifest values are shown in the form and JSON panels above.
              </span>
              <p className="field-note">
                Name: {mStr(manifest, "name") || "—"} · state:{" "}
                {stateLabel(draftState) || "—"}
              </p>
            </section>
          </div>
        </div>
      ) : null}
    </>
  );
}
