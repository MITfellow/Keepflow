"use client";

/**
 * /agents/new (D2): create an organization agent.
 * POST /dev/v1/organizations/{orgId}/agents {slug,name,tagline?,description?,
 * category?,version?} -> 201; on success routes to /agents/<slug>.
 * Field errors from problem+json fields[] map to fields; 404/501/network
 * failures show an unavailable banner and disable submit (nothing created).
 */

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, TextArea, TextField } from "@agentstore/ui";
import {
  DevApiError,
  createOrgAgent,
  fieldMessage,
  isUnavailableError,
  problemMessage,
  readStoredOrgId,
  type CreateOrgAgentBody,
} from "@/lib/devApi";
import { EmptyState } from "@/components/EmptyState";

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;

type FieldKey = "slug" | "name" | "tagline" | "description" | "category" | "version";

export default function NewAgentPage() {
  const router = useRouter();
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [tagline, setTagline] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("productivity");
  const [version, setVersion] = useState("0.1.0");
  const [errors, setErrors] = useState<Partial<Record<FieldKey, string>>>({});
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    setOrgId(readStoredOrgId());
    setOrgChecked(true);
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId) return;
    const nextErrors: Partial<Record<FieldKey, string>> = {};
    const cleanSlug = slug.trim().toLowerCase();
    if (cleanSlug.length < 2 || cleanSlug.length > 60 || !SLUG_RE.test(cleanSlug)) {
      nextErrors.slug =
        "Use 2 to 60 characters: lowercase letters, numbers, and hyphens. It cannot start or end with a hyphen.";
    }
    if (name.trim().length < 1) {
      nextErrors.name = "Enter the agent name.";
    }
    if (version.trim().length < 1) {
      nextErrors.version = "Enter a version, for example 0.1.0.";
    }
    setErrors(nextErrors);
    setSubmitError(null);
    if (Object.keys(nextErrors).length > 0) return;

    const body: CreateOrgAgentBody = {
      slug: cleanSlug,
      name: name.trim(),
      ...(tagline.trim() ? { tagline: tagline.trim() } : {}),
      ...(description.trim() ? { description: description.trim() } : {}),
      ...(category.trim() ? { category: category.trim() } : {}),
      ...(version.trim() ? { version: version.trim() } : {}),
    };
    setBusy(true);
    setBlocked(null);
    try {
      const created = await createOrgAgent(orgId, body);
      router.push(`/agents/${encodeURIComponent(created.slug || cleanSlug)}`);
    } catch (error) {
      if (isUnavailableError(error)) {
        setBlocked(
          `${problemMessage(error)} Your agent was not created.`,
        );
      } else if (error instanceof DevApiError) {
        const fields = error.fields;
        const mapped: Partial<Record<FieldKey, string>> = {};
        const slugMsg = fieldMessage(fields, ["slug"]);
        const nameMsg = fieldMessage(fields, ["name"]);
        const taglineMsg = fieldMessage(fields, ["tagline"]);
        const descriptionMsg = fieldMessage(fields, ["description"]);
        const categoryMsg = fieldMessage(fields, ["category"]);
        const versionMsg = fieldMessage(fields, ["version"]);
        if (slugMsg) mapped.slug = slugMsg;
        if (nameMsg) mapped.name = nameMsg;
        if (taglineMsg) mapped.tagline = taglineMsg;
        if (descriptionMsg) mapped.description = descriptionMsg;
        if (categoryMsg) mapped.category = categoryMsg;
        if (versionMsg) mapped.version = versionMsg;
        if (Object.keys(mapped).length > 0) {
          setErrors(mapped);
        } else if (error.status === 409) {
          setErrors({
            slug: "An agent with this slug already exists in your organization. Choose a different slug.",
          });
        } else {
          setSubmitError(problemMessage(error));
        }
      } else {
        setSubmitError(problemMessage(error));
      }
    } finally {
      setBusy(false);
    }
  }

  if (!orgChecked) {
    return (
      <>
        <h1>New agent</h1>
        <p role="status">Loading…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="New agent"
        description="Select or create an organization first. No organization is stored in this browser yet, so there is nowhere to create this agent."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  return (
    <>
      <h1>New agent</h1>
      <p className="field-note">
        Creates the agent and its first version in draft state. You will edit
        the listing draft next.
      </p>

      {blocked ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Agent service not connected yet</p>
          <p>{blocked}</p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => setBlocked(null)}
          >
            Try again
          </Button>
        </div>
      ) : null}

      {submitError ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Agent was not created</p>
          <p>{submitError}</p>
        </div>
      ) : null}

      <form className="form-stack" onSubmit={(e) => void submit(e)} noValidate>
        <TextField
          id="agent-slug"
          label="Slug (web address name)"
          required
          value={slug}
          error={errors.slug}
          hint="Lowercase letters, numbers, and hyphens. 2 to 60 characters."
          onChange={(e) => setSlug(e.target.value.toLowerCase())}
        />
        <TextField
          id="agent-name"
          label="Name"
          required
          value={name}
          error={errors.name}
          onChange={(e) => setName(e.target.value)}
        />
        <TextField
          id="agent-tagline"
          label="Tagline"
          value={tagline}
          error={errors.tagline}
          hint="Optional. One short sentence shown in lists."
          onChange={(e) => setTagline(e.target.value)}
        />
        <TextArea
          id="agent-description"
          label="Description"
          value={description}
          error={errors.description}
          hint="Optional. Longer plain-text description of what the agent does."
          rows={5}
          onChange={(e) => setDescription(e.target.value)}
        />
        <TextField
          id="agent-category"
          label="Category"
          value={category}
          error={errors.category}
          hint="One category for the first draft, for example productivity."
          onChange={(e) => setCategory(e.target.value)}
        />
        <TextField
          id="agent-version"
          label="First version"
          required
          value={version}
          error={errors.version}
          hint="Version number for the first draft, for example 0.1.0."
          onChange={(e) => setVersion(e.target.value)}
        />
        <div className="join-actions">
          <Button
            type="submit"
            size="large"
            loading={busy}
            disabled={Boolean(blocked)}
            aria-describedby={blocked ? "create-blocked-reason" : undefined}
          >
            Create agent
          </Button>
          <a className="button button-secondary-local" href="/agents">
            Back to agents
          </a>
          {blocked ? (
            <span className="action-reason" id="create-blocked-reason">
              Disabled until the agent service responds. Use “Try again”
              above.
            </span>
          ) : null}
        </div>
      </form>
    </>
  );
}
