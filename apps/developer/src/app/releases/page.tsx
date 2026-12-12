"use client";

/**
 * /releases (D3): signing keys, chunked .zip upload + signed completion,
 * release list, and a live status timeline (SSE).
 *
 * Contract (fixed backend, parallel build): session-cookie /dev/v1 calls
 * via @/lib/devApi. The portal never sees a private key: only public keys
 * are registered, and the Ed25519 signature is pasted in after signing
 * locally with tooling/CLI. Upload parts are 4 MiB sequential PUTs with a
 * stable per-part Idempotency-Key; a failed part can be retried from the
 * first missing part (server state read back via GET upload session).
 * Status events stream over EventSource and the stream closes after
 * release.stored; there is no recorded-events JSON endpoint.
 */

import { useEffect, useRef, useState } from "react";
import {
  Badge,
  Button,
  DataTable,
  ProgressBar,
  Select,
  StatusTimeline,
  TextArea,
  TextField,
} from "@agentstore/ui";
import type {
  DataTableColumn,
  StatusTimelineStage,
  StatusTone,
} from "@agentstore/ui";
import {
  DevApiError,
  completeUpload,
  createUploadSession,
  fieldMessage,
  getUploadSession,
  isUnavailableError,
  listReleases,
  listSigningKeys,
  newIdempotencyKey,
  problemMessage,
  putUploadPart,
  readStoredOrgId,
  registerSigningKey,
  releaseEventsUrl,
  revokeSigningKey,
  type ProblemField,
  type ReleaseItem,
  type ReleaseSubmitResult,
  type SigningKeyItem,
  type UploadSession,
} from "@/lib/devApi";
import { EmptyState } from "@/components/EmptyState";

const PART_SIZE_BYTES = 4 * 1024 * 1024;

function toneForState(state: string): StatusTone {
  switch (state) {
    case "live":
    case "published":
    case "approved":
    case "stored":
      return "success";
    case "changes_requested":
    case "rolled_back":
      return "warning";
    case "rejected":
    case "suspended":
    case "revoked":
    case "removed":
    case "failed":
      return "danger";
    case "submitted":
    case "validating":
    case "scanning":
    case "evaluating":
    case "in_review":
    case "scheduled":
    case "rolling_out":
    case "received":
      return "info";
    default:
      return "neutral";
  }
}

function stateLabel(state: string): string {
  const spaced = state.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function formatDateTime(value?: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function shortHash(hash?: string): string {
  if (!hash) return "—";
  return hash.length > 16 ? `${hash.slice(0, 12)}…` : hash;
}

function humanEventLabel(eventType: string): string {
  const cleaned = eventType.replace(/^release\./, "").replace(/_/g, " ");
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function toneForEvent(eventType: string): StatusTone {
  const t = eventType.toLowerCase();
  if (t === "release.stored" || t.includes("stored") || t.includes("published")) {
    return "success";
  }
  if (t.includes("fail") || t.includes("error") || t.includes("reject")) {
    return "danger";
  }
  if (t.includes("sign") || t.includes("verif") || t.includes("scan")) {
    return "info";
  }
  return "neutral";
}

/** Part numbers the server already holds, whatever shape `parts` takes. */
function receivedPartNumbers(session: UploadSession): Set<number> {
  const received = new Set<number>();
  for (const part of session.parts ?? []) {
    if (typeof part === "number" && Number.isFinite(part)) {
      received.add(part);
    } else if (part !== null && typeof part === "object") {
      if (typeof part.partNumber === "number") received.add(part.partNumber);
    }
  }
  return received;
}

function payloadSummary(payload: unknown): string | undefined {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  for (const key of ["message", "detail", "summary", "status", "state"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function completeErrorTitle(code: string, fallback: string): string {
  switch (code) {
    case "signature_invalid":
      return "Signature could not be verified";
    case "archive_path_invalid":
      return "Archive contents are not accepted";
    case "key_untrusted":
      return "Signing key is not trusted";
    default:
      return fallback;
  }
}

interface ReleaseEventItem {
  id: string;
  eventType: string;
  payload: unknown;
  createdAt?: string;
}

type UploadPhase =
  | "idle"
  | "creating"
  | "uploading"
  | "failed"
  | "ready"
  | "done";

type StreamStatus = "idle" | "connecting" | "live" | "ended" | "error";

interface CompleteError {
  title: string;
  message: string;
  code: string;
  fields: ProblemField[];
}

export default function ReleasesPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  /* Signing keys */
  const [signingKeys, setSigningKeys] = useState<SigningKeyItem[]>([]);
  const [keysLoading, setKeysLoading] = useState(false);
  const [keysUnavailable, setKeysUnavailable] = useState<string | null>(null);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [keyFields, setKeyFields] = useState<ProblemField[]>([]);
  const [keyLabel, setKeyLabel] = useState("");
  const [keyPem, setKeyPem] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [keySuccess, setKeySuccess] = useState<string | null>(null);
  const [revokeConfirmId, setRevokeConfirmId] = useState<string | null>(null);
  const [revokeBusyId, setRevokeBusyId] = useState<string | null>(null);

  /* Upload + complete */
  const [selectedFileInfo, setSelectedFileInfo] = useState<{
    name: string;
    size: number;
  } | null>(null);
  const [uploadSession, setUploadSession] = useState<UploadSession | null>(null);
  const [uploadedParts, setUploadedParts] = useState<number[]>([]);
  const [uploadPhase, setUploadPhase] = useState<UploadPhase>("idle");
  const [uploadStatusText, setUploadStatusText] = useState("");
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadErrorFields, setUploadErrorFields] = useState<ProblemField[]>([]);
  const [envelopeKeyId, setEnvelopeKeyId] = useState("");
  const [signature, setSignature] = useState("");
  const [completeBusy, setCompleteBusy] = useState(false);
  const [completeError, setCompleteError] = useState<CompleteError | null>(null);
  const [completeResult, setCompleteResult] =
    useState<ReleaseSubmitResult | null>(null);

  const fileRef = useRef<File | null>(null);
  const completeIdempotencyRef = useRef<string | null>(null);

  /* Releases + timeline */
  const [releases, setReleases] = useState<ReleaseItem[]>([]);
  const [releasesLoading, setReleasesLoading] = useState(false);
  const [releasesUnavailable, setReleasesUnavailable] = useState<string | null>(
    null,
  );
  const [releasesError, setReleasesError] = useState<string | null>(null);
  const [selectedReleaseId, setSelectedReleaseId] = useState<string | null>(null);
  const [events, setEvents] = useState<ReleaseEventItem[]>([]);
  const [streamStatus, setStreamStatus] = useState<StreamStatus>("idle");
  const [streamAttempt, setStreamAttempt] = useState(0);

  async function loadKeys(id: string) {
    setKeysLoading(true);
    setKeysUnavailable(null);
    setKeysError(null);
    try {
      const result = await listSigningKeys(id);
      setSigningKeys(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setSigningKeys([]);
      if (isUnavailableError(error)) {
        setKeysUnavailable(
          `${problemMessage(error)} Your signing keys could not be loaded.`,
        );
      } else {
        // 401/403 and other gating errors are shown as the server sent them.
        setKeysError(problemMessage(error));
      }
    } finally {
      setKeysLoading(false);
    }
  }

  async function loadReleases(id: string) {
    setReleasesLoading(true);
    setReleasesUnavailable(null);
    setReleasesError(null);
    try {
      const result = await listReleases(id);
      setReleases(Array.isArray(result.items) ? result.items : []);
    } catch (error) {
      setReleases([]);
      if (isUnavailableError(error)) {
        setReleasesUnavailable(
          `${problemMessage(error)} Your releases could not be loaded.`,
        );
      } else {
        setReleasesError(problemMessage(error));
      }
    } finally {
      setReleasesLoading(false);
    }
  }

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void loadKeys(stored);
      void loadReleases(stored);
    }
    // Mount-only org read, mirroring /agents; org id never changes here.
  }, []);

  /* ---- Signing keys actions ---- */

  async function registerKey(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId) return;
    setKeySuccess(null);
    setKeysError(null);
    setKeyFields([]);
    if (!keyLabel.trim()) {
      setKeysError("Give the key a label so you can recognise it later.");
      return;
    }
    if (!keyPem.trim()) {
      setKeysError("Paste the public key PEM. Only the public key is registered.");
      return;
    }
    setKeyBusy(true);
    try {
      const created = await registerSigningKey(
        orgId,
        keyLabel.trim(),
        keyPem.trim(),
      );
      setKeyPem("");
      setEnvelopeKeyId(created.keyId);
      setKeySuccess(
        `Registered key “${created.label}” (key ID ${created.keyId}).`,
      );
      await loadKeys(orgId);
    } catch (error) {
      if (error instanceof DevApiError && error.fields.length > 0) {
        setKeyFields(error.fields);
      }
      setKeysError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No key was registered.`
          : problemMessage(error),
      );
    } finally {
      setKeyBusy(false);
    }
  }

  async function revokeKey(key: SigningKeyItem) {
    if (!orgId) return;
    setRevokeBusyId(key.id);
    setKeysError(null);
    setKeySuccess(null);
    try {
      await revokeSigningKey(orgId, key.id);
      setRevokeConfirmId(null);
      if (key.keyId && envelopeKeyId === key.keyId) {
        setEnvelopeKeyId("");
      }
      setKeySuccess(`Revoked signing key “${key.label}”.`);
      await loadKeys(orgId);
    } catch (error) {
      setKeysError(problemMessage(error));
    } finally {
      setRevokeBusyId(null);
    }
  }

  /* ---- Upload actions ---- */

  async function uploadParts(
    file: File,
    session: UploadSession,
    alreadyReceived: Set<number>,
  ) {
    if (!orgId || !session.id) return;
    const partSize =
      session.partSize && session.partSize > 0
        ? session.partSize
        : PART_SIZE_BYTES;
    const totalParts =
      session.partCount && session.partCount > 0
        ? session.partCount
        : Math.max(1, Math.ceil(file.size / partSize));
    const done = new Set(alreadyReceived);
    setUploadedParts([...done].sort((a, b) => a - b));
    setUploadPhase("uploading");
    setUploadError(null);
    setUploadErrorFields([]);
    let currentPart = 0;
    try {
      for (let partNumber = 1; partNumber <= totalParts; partNumber += 1) {
        if (done.has(partNumber)) continue;
        currentPart = partNumber;
        setUploadStatusText(`Uploading part ${partNumber} of ${totalParts}…`);
        const start = (partNumber - 1) * partSize;
        const end = Math.min(start + partSize, file.size);
        await putUploadPart(orgId, session.id, partNumber, file.slice(start, end));
        done.add(partNumber);
        setUploadedParts([...done].sort((a, b) => a - b));
      }
      setUploadPhase("ready");
      setUploadStatusText(
        `All ${totalParts} parts uploaded. Paste your signature below to complete the release.`,
      );
    } catch (error) {
      setUploadPhase("failed");
      setUploadStatusText(
        currentPart > 0
          ? `Upload stopped at part ${currentPart} of ${totalParts}.`
          : "Upload failed.",
      );
      if (error instanceof DevApiError && error.fields.length > 0) {
        setUploadErrorFields(error.fields);
      }
      setUploadError(
        isUnavailableError(error)
          ? `${problemMessage(error)} Parts already received are kept on the server; resume uploads the missing parts only.`
          : problemMessage(error),
      );
    }
  }

  async function startUpload(file: File) {
    if (!orgId) return;
    setUploadSession(null);
    setUploadedParts([]);
    setUploadError(null);
    setUploadErrorFields([]);
    setCompleteError(null);
    setCompleteResult(null);
    setSignature("");
    completeIdempotencyRef.current = null;
    setUploadPhase("creating");
    setUploadStatusText("Creating an upload session…");
    try {
      const session = await createUploadSession(
        orgId,
        file.name,
        file.size,
        PART_SIZE_BYTES,
      );
      if (!session.id) {
        setUploadPhase("failed");
        setUploadStatusText("Upload could not start.");
        setUploadError(
          "The service did not return an upload session id, so no parts were sent.",
        );
        return;
      }
      setUploadSession(session);
      await uploadParts(file, session, new Set<number>());
    } catch (error) {
      setUploadPhase("failed");
      setUploadStatusText("Upload could not start.");
      if (error instanceof DevApiError && error.fields.length > 0) {
        setUploadErrorFields(error.fields);
      }
      setUploadError(
        isUnavailableError(error)
          ? `${problemMessage(error)} No upload session was created.`
          : problemMessage(error),
      );
    }
  }

  async function resumeUpload() {
    const file = fileRef.current;
    if (!orgId || !file || !uploadSession?.id) return;
    setUploadStatusText("Checking which parts the service already has…");
    let alreadyReceived = new Set(uploadedParts);
    let latestSession = uploadSession;
    try {
      const stat = await getUploadSession(orgId, uploadSession.id);
      alreadyReceived = receivedPartNumbers(stat);
      latestSession = { ...uploadSession, ...stat, id: uploadSession.id };
      setUploadSession(latestSession);
    } catch {
      // Fall back to the parts this page knows landed; the stable per-part
      // Idempotency-Key makes re-sending a part safe.
    }
    await uploadParts(file, latestSession, alreadyReceived);
  }

  function onFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setUploadError(null);
    setUploadErrorFields([]);
    setCompleteError(null);
    setCompleteResult(null);
    setUploadPhase("idle");
    setUploadStatusText("");
    if (!file.name.toLowerCase().endsWith(".zip")) {
      fileRef.current = null;
      setSelectedFileInfo(null);
      setUploadError("Choose a .zip archive for this release.");
      return;
    }
    if (file.size === 0) {
      fileRef.current = null;
      setSelectedFileInfo(null);
      setUploadError("That file is empty. Choose a .zip archive with contents.");
      return;
    }
    fileRef.current = file;
    setSelectedFileInfo({ name: file.name, size: file.size });
    void startUpload(file);
  }

  /* ---- Complete (signed) release ---- */

  async function completeRelease() {
    if (!orgId || !uploadSession?.id) return;
    setCompleteError(null);
    setCompleteResult(null);
    const keyId = envelopeKeyId.trim();
    const sig = signature.trim();
    if (!keyId) {
      setCompleteError({
        title: "Key ID is missing",
        message: "Select a registered signing key or paste its key ID.",
        code: "missing_key_id",
        fields: [],
      });
      return;
    }
    if (!sig) {
      setCompleteError({
        title: "Signature is missing",
        message: "Paste the base64 Ed25519 signature from your tooling.",
        code: "missing_signature",
        fields: [],
      });
      return;
    }
    if (!completeIdempotencyRef.current) {
      completeIdempotencyRef.current = newIdempotencyKey();
    }
    setCompleteBusy(true);
    setUploadStatusText("Completing the release…");
    try {
      const result = await completeUpload(
        orgId,
        uploadSession.id,
        { keyId, alg: "ed25519", sig },
        completeIdempotencyRef.current,
      );
      setCompleteResult(result);
      setSignature("");
      setUploadPhase("done");
      setUploadStatusText("Release submitted.");
      const releaseId = result.releaseId || result.id;
      await loadReleases(orgId);
      if (releaseId) {
        setSelectedReleaseId(releaseId);
      }
    } catch (error) {
      setUploadStatusText("Completion did not succeed. Your upload is kept.");
      const fields = error instanceof DevApiError ? error.fields : [];
      const code = error instanceof DevApiError ? error.code : "unknown";
      setCompleteError({
        title: completeErrorTitle(
          code,
          error instanceof DevApiError ? error.title : "Completion failed",
        ),
        message: problemMessage(error),
        code,
        fields,
      });
    } finally {
      setCompleteBusy(false);
    }
  }

  /* ---- Live status timeline (SSE) ---- */

  useEffect(() => {
    if (!orgId || !selectedReleaseId) {
      setEvents([]);
      setStreamStatus("idle");
      return;
    }
    setEvents([]);
    setStreamStatus("connecting");
    let source: EventSource | null = null;
    let closed = false;
    let sawStored = false;
    let receivedCount = 0;
    let unnamedCount = 0;
    try {
      source = new EventSource(releaseEventsUrl(orgId, selectedReleaseId), {
        withCredentials: true,
      });
    } catch {
      setStreamStatus("error");
      return;
    }
    source.onopen = () => {
      if (!closed) setStreamStatus("live");
    };
    source.onmessage = (message: MessageEvent<string>) => {
      let data: unknown;
      try {
        data = JSON.parse(message.data) as unknown;
      } catch {
        return;
      }
      const record =
        data !== null && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {};
      const eventType =
        typeof record["eventType"] === "string" ? record["eventType"] : "event";
      const createdAt =
        typeof record["createdAt"] === "string" ? record["createdAt"] : undefined;
      unnamedCount += 1;
      const id = message.lastEventId || `event-${unnamedCount}`;
      receivedCount += 1;
      if (eventType === "release.stored") {
        sawStored = true;
      }
      setEvents((previous) =>
        previous.some((entry) => entry.id === id)
          ? previous
          : [
              ...previous,
              { id, eventType, payload: record["payload"], createdAt },
            ],
      );
      if (eventType === "release.stored") {
        setStreamStatus("ended");
        source?.close();
      }
    };
    source.onerror = () => {
      if (closed) return;
      // The server closes the stream after release.stored; that error is
      // the normal end, not a failure. Anything else ends the live view:
      // events already shown stay shown.
      setStreamStatus(
        sawStored ? "ended" : receivedCount > 0 ? "ended" : "error",
      );
      source?.close();
    };
    return () => {
      closed = true;
      source?.close();
    };
    // streamAttempt is the manual "load recorded events" retry trigger.
  }, [orgId, selectedReleaseId, streamAttempt]);

  const activeKeys = signingKeys.filter((key) => !key.revokedAt);
  const partCount = uploadSession?.partCount ?? 0;
  const uploadPercent =
    partCount > 0 ? Math.round((uploadedParts.length / partCount) * 100) : 0;
  const storedSeen = events.some((entry) => entry.eventType === "release.stored");

  const selectedRelease =
    releases.find((release) => release.id === selectedReleaseId) ??
    (completeResult &&
    selectedReleaseId &&
    (completeResult.releaseId === selectedReleaseId ||
      completeResult.id === selectedReleaseId)
      ? {
          id: selectedReleaseId,
          slug: completeResult.slug,
          version: completeResult.version,
          state: completeResult.state,
          contentHash: completeResult.contentHash,
        }
      : null);

  const timelineStages: StatusTimelineStage[] = events.map((entry, index) => {
    const isLast = index === events.length - 1;
    const payload = entry.payload;
    const hasPayload =
      payload !== undefined &&
      payload !== null &&
      !(typeof payload === "object" && Object.keys(payload).length === 0);
    return {
      id: entry.id,
      label: humanEventLabel(entry.eventType),
      tone: toneForEvent(entry.eventType),
      pulsing: isLast && streamStatus === "live" && !storedSeen,
      at: entry.createdAt,
      atLabel: entry.createdAt ? formatDateTime(entry.createdAt) : undefined,
      explanation: payloadSummary(payload),
      detail: hasPayload ? (
        <pre className="release-event-payload">
          {JSON.stringify(payload, null, 2)}
        </pre>
      ) : undefined,
    };
  });

  /* Client-side empty-field messages for the key form render inline on the
     field (input preserved); server refusals still use the banner above. */
  const keyLabelFieldError = keysError?.startsWith("Give the key a label")
    ? keysError
    : undefined;
  const keyPemFieldError = keysError?.startsWith("Paste the public key PEM")
    ? keysError
    : undefined;

  const releaseColumns: DataTableColumn<ReleaseItem>[] = [
    {
      id: "slug",
      header: "Slug",
      render: (row) => {
        const selected = row.id === selectedReleaseId;
        return (
          <>
            <span className="table-cell-label" aria-hidden="true">
              Slug
            </span>
            <button
              type="button"
              className="release-row-button"
              aria-current={selected ? true : undefined}
              onClick={() => setSelectedReleaseId(row.id)}
            >
              {row.slug}
              {selected ? <span className="visually-hidden"> (selected)</span> : null}
            </button>
          </>
        );
      },
    },
    {
      id: "version",
      header: "Version",
      render: (row) => (
        <>
          <span className="table-cell-label" aria-hidden="true">
            Version
          </span>
          <span>{row.version || "—"}</span>
        </>
      ),
    },
    {
      id: "state",
      header: "State",
      render: (row) => (
        <>
          <span className="table-cell-label" aria-hidden="true">
            State
          </span>
          <Badge tone={toneForState(row.state)}>{stateLabel(row.state)}</Badge>
        </>
      ),
    },
    {
      id: "contentHash",
      header: "Content hash",
      render: (row) => (
        <>
          <span className="table-cell-label" aria-hidden="true">
            Content hash
          </span>
          <code className="release-hash" title={row.contentHash || undefined}>
            {shortHash(row.contentHash)}
          </code>
        </>
      ),
    },
    {
      id: "updatedAt",
      header: "Updated",
      render: (row) => (
        <>
          <span className="table-cell-label" aria-hidden="true">
            Updated
          </span>
          <span>{formatDateTime(row.updatedAt ?? row.createdAt)}</span>
        </>
      ),
    },
  ];

  if (!orgChecked) {
    return (
      <>
        <h1>Releases</h1>
        <p role="status">Loading releases…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Releases"
        description="Select or create an organization first. No organization is stored in this browser yet, so signing keys, uploads, and releases cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Releases</h1>
          <p>
            Register a signing key, upload a signed release archive, and
            follow its status. The portal never sees your private key.
          </p>
        </div>
      </div>

      {/* a. Signing keys */}
      <section className="panel" aria-labelledby="signing-keys-title">
        <h2 id="signing-keys-title">Signing keys</h2>
        <p>
          Public keys your organization trusts for release signatures.
          Registering and revoking keys needs an owner or admin role; the
          service decides and any refusal is shown here as sent.
        </p>

        {keysUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Signing-key service not connected yet</p>
            <p>{keysUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadKeys(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {keysError && !keyLabelFieldError && !keyPemFieldError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Signing keys could not be updated</p>
            <p>{keysError}</p>
            {keyFields.length > 0 ? (
              <ul className="field-issues">
                {keyFields.map((field, index) => (
                  <li key={`${field.path}-${index}`}>
                    <code>{field.path || "key"}</code>:{" "}
                    {field.message ?? field.issue ?? "Check this field."}
                    {field.message && field.issue ? ` (${field.issue})` : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {keySuccess ? (
          <p className="notice notice-success" role="status">
            {keySuccess}
          </p>
        ) : null}

        {keysLoading ? <p role="status">Loading signing keys…</p> : null}

        {!keysLoading && !keysUnavailable && signingKeys.length === 0 ? (
          <p className="field-note">
            No signing keys registered yet. Register your first key below —
            only the public key is uploaded; the private key stays in your
            tooling.
          </p>
        ) : null}

        {signingKeys.length > 0 ? (
          <ul className="release-key-list">
            {signingKeys.map((key) => {
              const revoked = Boolean(key.revokedAt);
              const confirming = revokeConfirmId === key.id;
              return (
                <li key={key.id} className="release-key-row">
                  <div className="release-key-main">
                    <span className="release-key-label">{key.label}</span>{" "}
                    {revoked ? (
                      <Badge tone="danger">Revoked</Badge>
                    ) : (
                      <Badge tone="success">Active</Badge>
                    )}
                    <div className="release-key-meta">
                      {key.keyId ? (
                        <span>
                          Key ID <code className="release-hash">{key.keyId}</code>
                        </span>
                      ) : null}{" "}
                      <span>Created {formatDateTime(key.createdAt)}</span>
                      {revoked ? (
                        <span> · Revoked {formatDateTime(key.revokedAt ?? undefined)}</span>
                      ) : null}
                      {key.fingerprint ? (
                        <span> · Fingerprint {shortHash(key.fingerprint)}</span>
                      ) : null}
                    </div>
                    {confirming ? (
                      <div className="release-inline-confirm" role="alert">
                        <p>
                          Revoke signing key “{key.label}”? Releases signed
                          with it will no longer be trusted. This cannot be
                          undone for this key.
                        </p>
                        <div className="release-actions-row">
                          <Button
                            type="button"
                            variant="danger"
                            size="large"
                            loading={revokeBusyId === key.id}
                            onClick={() => void revokeKey(key)}
                          >
                            Confirm revoke
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            size="large"
                            disabled={revokeBusyId === key.id}
                            onClick={() => setRevokeConfirmId(null)}
                          >
                            Cancel
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                  {!revoked && !confirming ? (
                    <Button
                      type="button"
                      variant="danger"
                      size="large"
                      aria-label={`Revoke signing key ${key.label}`}
                      onClick={() => setRevokeConfirmId(key.id)}
                    >
                      Revoke key
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}

        <form className="form-stack" onSubmit={registerKey} noValidate>
          <p className="field-note">
            Your private key never leaves your machine/tooling — register only
            the public key.
          </p>
          <TextField
            id="signing-key-label"
            label="Key label"
            required
            value={keyLabel}
            error={fieldMessage(keyFields, ["label"]) ?? keyLabelFieldError}
            onChange={(event) => setKeyLabel(event.target.value)}
          />
          <TextArea
            id="signing-key-pem"
            label="Public key PEM"
            required
            rows={6}
            className="json-textarea"
            hint="Paste the PEM public key (Ed25519), for example the -----BEGIN PUBLIC KEY----- block from your tooling."
            value={keyPem}
            error={
              fieldMessage(keyFields, ["publicKeyPem", "publicKey"]) ??
              keyPemFieldError
            }
            onChange={(event) => setKeyPem(event.target.value)}
          />
          <div className="release-actions-row">
            <Button type="submit" size="large" loading={keyBusy}>
              Register key
            </Button>
          </div>
        </form>
      </section>

      {/* b. Submit a release */}
      <section className="panel" aria-labelledby="submit-release-title">
        <h2 id="submit-release-title">Submit a release</h2>
        <p>
          Upload the release archive in 4 MiB parts, then complete the
          release with an Ed25519 signature over the canonical manifest JSON.
        </p>

        <div className="form-stack">
          <div className="release-file-field">
            <label htmlFor="release-file">Release archive (.zip)</label>
            <input
              id="release-file"
              type="file"
              accept=".zip,application/zip"
              className="release-file-input"
              aria-describedby="release-file-hint"
              onChange={onFileChange}
            />
            <p id="release-file-hint" className="field-note">
              Choosing a file starts the upload immediately.
            </p>
          </div>

          {selectedFileInfo ? (
            <p className="field-note" role="status">
              Selected: {selectedFileInfo.name} ({formatBytes(selectedFileInfo.size)})
            </p>
          ) : null}

          {partCount > 0 ? (
            <>
              <p className="field-note release-progress-note">
                Uploaded {uploadedParts.length} of {partCount} parts (
                {uploadPercent}%)
              </p>
              <ProgressBar
                value={uploadPercent}
                label={`Upload progress, ${uploadedParts.length} of ${partCount} parts`}
              />
            </>
          ) : null}

          {uploadStatusText ? (
            <p
              role="status"
              aria-live="polite"
              className="save-status editor-save-status"
            >
              {uploadStatusText}
            </p>
          ) : null}

          {uploadSession?.id ? (
            <p className="field-note">
              Upload session <code>{uploadSession.id}</code> is kept on this
              page
              {uploadSession.expiresAt
                ? ` (expires ${formatDateTime(uploadSession.expiresAt)})`
                : ""}
              . If a part fails, resume uploads only the missing parts.
            </p>
          ) : null}

          {uploadError ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">Upload did not finish</p>
              <p>{uploadError}</p>
              {uploadErrorFields.length > 0 ? (
                <ul className="field-issues">
                  {uploadErrorFields.map((field, index) => (
                    <li key={`${field.path}-${index}`}>
                      <code>{field.path || "upload"}</code>:{" "}
                      {field.message ?? field.issue ?? "Check this field."}
                      {field.message && field.issue ? ` (${field.issue})` : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {uploadPhase === "failed" && uploadSession?.id && fileRef.current ? (
                <Button
                  type="button"
                  size="large"
                  onClick={() => void resumeUpload()}
                >
                  Resume upload
                </Button>
              ) : null}
            </div>
          ) : null}

          <p className="field-note">
            Sign the canonical manifest JSON with your private key using your
            tooling/CLI; paste the base64 signature here. The portal never
            sees your private key.
          </p>

          <Select
            id="release-signing-key"
            label="Signing key"
            hint={
              activeKeys.length > 0
                ? "Choosing a registered key fills in its key ID below."
                : "No active signing keys are registered. Register one above, or type a key ID below."
            }
            value={envelopeKeyId}
            disabled={activeKeys.length === 0}
            onChange={(event) => setEnvelopeKeyId(event.target.value)}
          >
            <option value="">Select a signing key</option>
            {activeKeys.map((key) => (
              <option key={key.id} value={key.keyId ?? key.id}>
                {key.label}
                {key.keyId ? ` (${key.keyId})` : ""}
              </option>
            ))}
          </Select>

          <TextField
            id="release-key-id"
            label="Key ID"
            required
            value={envelopeKeyId}
            onChange={(event) => setEnvelopeKeyId(event.target.value)}
          />

          <TextArea
            id="release-signature"
            label="Signature (base64)"
            required
            rows={4}
            className="json-textarea"
            hint="Base64 Ed25519 signature of the canonical manifest JSON, from your tooling/CLI."
            value={signature}
            onChange={(event) => setSignature(event.target.value)}
          />

          {completeError ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">{completeError.title}</p>
              <p>{completeError.message}</p>
              <p className="field-note">
                Server code: <code>{completeError.code}</code>. Your uploaded
                parts are kept, so fix the problem and complete again.
              </p>
              {completeError.fields.length > 0 ? (
                <ul className="field-issues">
                  {completeError.fields.map((field, index) => (
                    <li key={`${field.path}-${index}`}>
                      <code>{field.path || "envelope"}</code>:{" "}
                      {field.message ?? field.issue ?? "Check this field."}
                      {field.message && field.issue ? ` (${field.issue})` : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {completeResult ? (
            <div className="notice notice-success" role="status">
              <p className="banner-title">Release submitted</p>
              <p>
                <code>{completeResult.slug}</code> version{" "}
                {completeResult.version} ·{" "}
                <Badge tone={toneForState(completeResult.state)}>
                  {stateLabel(completeResult.state)}
                </Badge>{" "}
                · content hash{" "}
                <code className="release-hash">
                  {shortHash(completeResult.contentHash)}
                </code>
                {completeResult.status ? ` · status ${completeResult.status}` : ""}
              </p>
              <p>Its status timeline is shown below.</p>
            </div>
          ) : null}

          <div className="release-actions-row">
            <Button
              type="button"
              size="large"
              loading={completeBusy}
              disabled={
                uploadPhase !== "ready" || !uploadSession?.id || completeBusy
              }
              onClick={() => void completeRelease()}
            >
              Complete release
            </Button>
            {uploadPhase !== "ready" && uploadPhase !== "done" ? (
              <span className="field-note">
                Complete unlocks after every part has uploaded.
              </span>
            ) : null}
          </div>
        </div>
      </section>

      {/* c. Releases list */}
      <section className="panel" aria-labelledby="releases-list-title">
        <h2 id="releases-list-title">Releases</h2>
        <p>Select a slug to view its status timeline.</p>

        {releasesUnavailable ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Release service not connected yet</p>
            <p>{releasesUnavailable}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadReleases(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {releasesError ? (
          <div className="banner banner-danger" role="alert">
            <p className="banner-title">Releases could not be loaded</p>
            <p>{releasesError}</p>
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => void loadReleases(orgId)}
            >
              Try again
            </Button>
          </div>
        ) : null}

        {releasesLoading ? <p role="status">Loading releases…</p> : null}

        {!releasesLoading && !releasesUnavailable && !releasesError ? (
          <DataTable<ReleaseItem>
            columns={releaseColumns}
            rows={releases}
            getRowId={(row) => row.id}
            caption="Organization releases"
            ariaLabel="Organization releases"
            className="stack-table"
            empty={
              <p>No releases yet. Submit a signed release above to see it here.</p>
            }
          />
        ) : null}

        <div className="release-actions-row">
          <Button
            type="button"
            variant="secondary"
            size="large"
            loading={releasesLoading}
            onClick={() => void loadReleases(orgId)}
          >
            Refresh releases
          </Button>
        </div>
      </section>

      {/* d. Status timeline */}
      <section className="panel" aria-labelledby="release-timeline-title">
        <h2 id="release-timeline-title">Release status</h2>

        {!selectedReleaseId ? (
          <p className="field-note">
            Select a release above to see its status timeline.
          </p>
        ) : (
          <>
            <p className="studio-selected-agent">
              {selectedRelease ? (
                <>
                  <code>{selectedRelease.slug}</code> version{" "}
                  {selectedRelease.version}{" "}
                  <Badge tone={toneForState(selectedRelease.state)}>
                    {stateLabel(selectedRelease.state)}
                  </Badge>
                </>
              ) : (
                <>
                  Release <code>{selectedReleaseId}</code>
                </>
              )}
            </p>

            <p
              role="status"
              aria-live="polite"
              className="save-status editor-save-status"
            >
              {streamStatus === "connecting"
                ? "Connecting to the live status stream…"
                : streamStatus === "live"
                  ? "Listening for live status updates…"
                  : streamStatus === "ended"
                    ? storedSeen
                      ? "Status stream finished."
                      : "The live status stream ended. Events received so far are shown below."
                    : streamStatus === "error"
                      ? "The live status stream is unavailable."
                      : "Status stream not started."}
            </p>

            {storedSeen ? (
              <p className="notice notice-success" role="status">
                Stored — awaiting review (D6). The release is stored; review
                happens in a later step, not here.
              </p>
            ) : null}

            {streamStatus === "error" ? (
              <div className="banner banner-danger" role="alert">
                <p className="banner-title">Status stream unavailable</p>
                <p>
                  Live status could not be connected. There is no separate
                  recorded-events endpoint, so the button below reconnects
                  the live stream instead of loading a saved list.
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="large"
                  onClick={() => setStreamAttempt((attempt) => attempt + 1)}
                >
                  Load recorded events
                </Button>
              </div>
            ) : null}

            {streamStatus === "ended" && !storedSeen && events.length > 0 ? (
              <div className="banner" role="status">
                <p className="banner-title">Stream ended</p>
                <p>
                  The stream ended before a stored event arrived. The events
                  below are everything received so far.
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="large"
                  onClick={() => setStreamAttempt((attempt) => attempt + 1)}
                >
                  Load recorded events
                </Button>
              </div>
            ) : null}

            {events.length > 0 ? (
              <StatusTimeline stages={timelineStages} />
            ) : streamStatus === "live" || streamStatus === "connecting" ? (
              <p className="field-note">Waiting for the first status event…</p>
            ) : streamStatus === "idle" ? (
              <p className="field-note">No status events yet.</p>
            ) : null}
          </>
        )}
      </section>
    </>
  );
}
