"use client";

/**
 * /settings (D1 UI): organization profile stub, wired-lite.
 * Reads the org id stored by /join, then GET /dev/v1/organizations/{orgId}
 * and shows name/slug/country/status/verificationState exactly as returned
 * (verificationState is server-held; this page never asserts a badge).
 * No org id -> empty state linking /join. 404/501/network -> unavailable
 * banner. Other settings sub-items stay honest placeholders (no routes yet).
 */

import { useEffect, useState } from "react";
import { Badge, Button } from "@agentstore/ui";
import type { StatusTone } from "@agentstore/ui";
import {
  devApiRequest,
  isUnavailableError,
  problemMessage,
  readStoredOrgId,
  type OrganizationSummary,
} from "@/lib/devApi";

function stateLabel(value: string): string {
  const spaced = value.replace(/[_-]+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function orgStatusTone(status: string): StatusTone {
  const normalized = status.toLowerCase();
  if (normalized === "active" || normalized === "verified") return "success";
  if (normalized === "suspended" || normalized === "revoked") return "danger";
  return "neutral";
}

function verificationTone(value: string): StatusTone {
  if (value === "verified") return "success";
  if (value === "unverified") return "warning";
  return "neutral";
}

const PLACEHOLDER_ITEMS = [
  { label: "Security", reason: "Not connected yet." },
  { label: "Notifications", reason: "Not connected yet." },
  { label: "Single sign-on", reason: "Not connected yet." },
  { label: "Teams", reason: "Not connected yet." },
] as const;

export default function SettingsPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [org, setOrg] = useState<OrganizationSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  async function load(id: string) {
    setLoading(true);
    setUnavailable(null);
    setLoadError(null);
    try {
      const raw = await devApiRequest<OrganizationSummary>(
        `/dev/v1/organizations/${id}`,
      );
      setOrg(raw);
    } catch (error) {
      setOrg(null);
      if (isUnavailableError(error)) {
        setUnavailable(
          `${problemMessage(error)} Organization details could not be loaded.`,
        );
      } else {
        setLoadError(problemMessage(error));
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    if (stored) {
      void load(stored);
    }
  }, []);

  return (
    <>
      <h1>Settings</h1>

      <nav aria-label="Organization settings">
        <ul className="settings-subnav">
          <li>
            <a href="/settings" aria-current="page">
              General
            </a>
          </li>
          <li>
            <a href="/settings/members">Members</a>
          </li>
          {PLACEHOLDER_ITEMS.map((item) => (
            <li key={item.label}>
              <span aria-disabled="true" title={item.reason}>
                {item.label} — {item.reason}
              </span>
            </li>
          ))}
        </ul>
      </nav>

      {!orgId ? (
        <section className="empty-state" aria-labelledby="org-profile-title">
          <h2 id="org-profile-title">Organization profile</h2>
          <p className="empty-state-text">
            Create or join an organization first. No organization is stored in
            this browser yet, so there is no profile to show.
          </p>
          <p>
            <a className="button button-primary" href="/join">
              Create or join an organization
            </a>
          </p>
        </section>
      ) : (
        <section className="panel" aria-labelledby="org-profile-title">
          <h2 id="org-profile-title">Organization profile</h2>
          {unavailable ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">
                Organization service not connected yet
              </p>
              <p>{unavailable}</p>
              <Button
                type="button"
                variant="secondary"
                size="large"
                onClick={() => void load(orgId)}
              >
                Try again
              </Button>
            </div>
          ) : null}
          {loadError ? (
            <div className="banner banner-danger" role="alert">
              <p className="banner-title">
                Organization details could not be loaded
              </p>
              <p>{loadError}</p>
              <Button
                type="button"
                variant="secondary"
                size="large"
                onClick={() => void load(orgId)}
              >
                Try again
              </Button>
            </div>
          ) : null}
          {loading ? <p role="status">Loading organization…</p> : null}
          {org ? (
            <dl className="kv-list">
              <dt>Name</dt>
              <dd>{org.name ?? "—"}</dd>
              <dt>Slug</dt>
              <dd>{org.slug ? <code>{org.slug}</code> : "—"}</dd>
              <dt>Country</dt>
              <dd>{org.countryRegion ?? "—"}</dd>
              <dt>Status</dt>
              <dd>
                {org.status ? (
                  <Badge tone={orgStatusTone(org.status)}>
                    {stateLabel(org.status)}
                  </Badge>
                ) : (
                  "—"
                )}
              </dd>
              <dt>Verification status</dt>
              <dd>
                {org.verificationState ? (
                  <>
                    <Badge tone={verificationTone(org.verificationState)}>
                      {org.verificationState === "verified"
                        ? "Verified"
                        : org.verificationState === "unverified"
                          ? "Not verified"
                          : stateLabel(org.verificationState)}
                    </Badge>{" "}
                    {org.verificationState === "verified"
                      ? "This organization has completed verification."
                      : org.verificationState === "unverified"
                        ? "This organization has not completed verification yet, so do not rely on it as verified."
                        : null}
                  </>
                ) : (
                  "—"
                )}
              </dd>
              <dt>Created</dt>
              <dd>{org.createdAt ?? "—"}</dd>
            </dl>
          ) : !loading && !unavailable && !loadError ? (
            <p>No organization details were returned by the service yet.</p>
          ) : null}
          <p>
            Profile editing (name, slug) is not connected yet. Changes will
            appear here once the settings API is available.
          </p>
          <p>
            <a href="/settings/members">
              Manage members and invitations — revoking an invitation asks you
              to confirm first
            </a>
          </p>
        </section>
      )}
    </>
  );
}
