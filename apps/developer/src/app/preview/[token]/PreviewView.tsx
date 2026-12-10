"use client";

/**
 * /preview/[token] (D2): public, unauthenticated listing preview.
 * Fetches GET /dev/v1/preview/{token} via fetchListingPreview, whose
 * discriminated result separates an invalid/expired token from an
 * unavailable service. Renders only what the manifest actually contains;
 * unknown values are shown as "not shown", never invented.
 */

import { Fragment, useCallback, useEffect, useState } from "react";
import { Badge, Button } from "@agentstore/ui";
import {
  fetchListingPreview,
  type ListingPreview,
} from "@/lib/devApi";

function rec(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function strArr(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function httpsUrl(value: unknown): string | undefined {
  const text = str(value);
  return text && text.startsWith("https://") ? text : undefined;
}

const PRICING_MODEL_LABELS: Record<string, string> = {
  free: "Free",
  per_run: "Per run",
  subscription: "Subscription",
  usage: "Usage-based",
};

function ListSection({
  title,
  items,
  emptyText,
}: {
  title: string;
  items: string[];
  emptyText: string;
}) {
  return (
    <section aria-labelledby={`preview-${title.toLowerCase().replace(/\s+/g, "-")}-title`}>
      <h2 id={`preview-${title.toLowerCase().replace(/\s+/g, "-")}-title`}>
        {title}
      </h2>
      {items.length > 0 ? (
        <ul>
          {items.map((item, index) => (
            <li key={`${item}-${index}`}>{item}</li>
          ))}
        </ul>
      ) : (
        <p>{emptyText}</p>
      )}
    </section>
  );
}

type PreviewLoadState =
  | { kind: "loading" }
  | { kind: "invalid" }
  | { kind: "unavailable"; message: string }
  | { kind: "ok"; preview: ListingPreview };

export function PreviewView({ token }: { token: string }) {
  const [state, setState] = useState<PreviewLoadState>({ kind: "loading" });

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    const result = await fetchListingPreview(token);
    if (result.kind === "ok") {
      setState({ kind: "ok", preview: result.preview });
    } else if (result.kind === "invalid") {
      setState({ kind: "invalid" });
    } else {
      setState({ kind: "unavailable", message: result.message });
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  if (state.kind === "loading") {
    return (
      <>
        <h1>Listing preview</h1>
        <p role="status">Loading preview…</p>
      </>
    );
  }

  if (state.kind === "invalid") {
    return (
      <section className="empty-state" aria-labelledby="preview-invalid-title">
        <h1 id="preview-invalid-title">Preview not available</h1>
        <p className="empty-state-text">
          This preview link is invalid or has expired. Preview links last up
          to 15 minutes. Ask the sender for a new link if you still need to
          see this draft.
        </p>
        <p>
          <a className="button button-primary" href="/">
            Go to the Developer Portal
          </a>
        </p>
      </section>
    );
  }

  if (state.kind === "unavailable") {
    return (
      <>
        <h1>Listing preview</h1>
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Preview service not connected yet</p>
          <p>{state.message} The preview could not be loaded right now.</p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => void load()}
          >
            Try again
          </Button>
        </div>
      </>
    );
  }

  const { preview } = state;
  const manifest = rec(preview.manifest);
  const name = str(manifest["name"]) ?? str(preview.slug) ?? "Untitled agent";
  const tagline = str(manifest["tagline"]);
  const description = str(manifest["description"]);
  const version = str(preview.version) ?? str(manifest["version"]);

  const publisher = {
    ...rec(manifest["publisher"]),
    ...rec(preview.publisher),
  };
  const publisherName = str(publisher["name"]);
  const publisherSlug = str(publisher["slug"]);
  const publisherVerified = publisher["verified"] === true;
  const publisherKnown = publisher["verified"] === false;

  const pricing = rec(manifest["pricing"]);
  const pricingModel = str(pricing["model"]);
  const pricingText = str(pricing["displayText"]);

  const permissions = Array.isArray(manifest["permissions"])
    ? manifest["permissions"].map((entry) => rec(entry))
    : [];

  const dataHandling = rec(manifest["dataHandling"]);
  const hasDataHandling = Object.keys(dataHandling).length > 0;

  const versions: Record<string, unknown>[] = Array.isArray(preview.versions)
    ? preview.versions.map((entry) => rec(entry))
    : Array.isArray(manifest["versions"])
      ? (manifest["versions"] as unknown[]).map((entry) => rec(entry))
      : [];

  const linkRows: Array<{ label: string; value: unknown }> = [
    { label: "Support", value: manifest["supportUrl"] },
    { label: "Privacy", value: manifest["privacyUrl"] },
    { label: "Terms", value: manifest["termsUrl"] },
    { label: "Status", value: manifest["statusUrl"] },
  ];

  return (
    <>
      <div className="banner" role="status">
        <p className="banner-title">
          Listing preview — draft, not published
        </p>
        <p>
          This is an unpublished draft shared for review. It is not listed in
          the store.
          {preview.state ? ` State: ${preview.state}.` : ""}
          {version ? ` Version: ${version}.` : ""}
        </p>
      </div>

      <h1>{name}</h1>
      {tagline ? <p>{tagline}</p> : null}

      <section className="panel" aria-labelledby="preview-publisher-title">
        <h2 id="preview-publisher-title">Publisher</h2>
        {publisherName || publisherSlug ? (
          <p>
            {publisherName ?? publisherSlug}
            {publisherName && publisherSlug ? (
              <>
                {" "}
                (<code>{publisherSlug}</code>)
              </>
            ) : null}{" "}
            {publisherVerified ? (
              <Badge tone="success">Verified</Badge>
            ) : publisherKnown ? (
              <Badge tone="neutral">Not verified</Badge>
            ) : null}
          </p>
        ) : (
          <p>Publisher not shown.</p>
        )}
      </section>

      {description ? (
        <section className="panel" aria-labelledby="preview-description-title">
          <h2 id="preview-description-title">About</h2>
          <p>{description}</p>
        </section>
      ) : null}

      <section className="panel" aria-labelledby="preview-scope-title">
        <h2 id="preview-scope-title">Scope</h2>
        <ListSection
          title="What it can do"
          items={strArr(manifest["canDo"])}
          emptyText="No capabilities listed."
        />
        <ListSection
          title="Limitations"
          items={strArr(manifest["limitations"])}
          emptyText="No limitations listed."
        />
        <h3>Categories</h3>
        {strArr(manifest["categories"]).length > 0 ? (
          <ul className="chip-list">
            {strArr(manifest["categories"]).map((category) => (
              <li key={category} className="chip">
                {category}
              </li>
            ))}
          </ul>
        ) : (
          <p>No categories listed.</p>
        )}
      </section>

      <section className="panel" aria-labelledby="preview-pricing-title">
        <h2 id="preview-pricing-title">Pricing</h2>
        {pricingModel || pricingText ? (
          <dl className="kv-list">
            <dt>Model</dt>
            <dd>
              {pricingModel
                ? (PRICING_MODEL_LABELS[pricingModel] ?? pricingModel)
                : "Not shown"}
            </dd>
            <dt>Price shown to buyers</dt>
            <dd>{pricingText ?? "Not shown"}</dd>
          </dl>
        ) : (
          <p>Pricing not shown.</p>
        )}
      </section>

      <section className="panel" aria-labelledby="preview-permissions-title">
        <h2 id="preview-permissions-title">Permissions</h2>
        {permissions.length > 0 ? (
          <ul>
            {permissions.map((permission, index) => {
              const scope = str(permission["scope"]) ?? "Permission";
              const justification = str(permission["justification"]);
              const resource = str(permission["resourcePattern"]);
              const risk = str(permission["risk"]);
              return (
                <li key={`${scope}-${index}`}>
                  <strong>{scope}</strong>
                  {justification ? ` — ${justification}` : ""}
                  {resource ? (
                    <>
                      {" "}
                      <span className="agent-tagline">Resource: {resource}</span>
                    </>
                  ) : null}
                  {risk ? (
                    <>
                      {" "}
                      <span className="agent-tagline">Risk: {risk}</span>
                    </>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : (
          <p>No permissions listed.</p>
        )}
      </section>

      <section className="panel" aria-labelledby="preview-coverage-title">
        <h2 id="preview-coverage-title">Languages and regions</h2>
        <dl className="kv-list">
          <dt>Languages</dt>
          <dd>
            {strArr(manifest["languages"]).length > 0
              ? strArr(manifest["languages"]).join(", ")
              : "Not shown"}
          </dd>
          <dt>Regions</dt>
          <dd>
            {strArr(manifest["regions"]).length > 0
              ? strArr(manifest["regions"]).join(", ")
              : "Not shown"}
          </dd>
        </dl>
      </section>

      <section className="panel" aria-labelledby="preview-versions-title">
        <h2 id="preview-versions-title">Versions</h2>
        {versions.length > 0 ? (
          <ul>
            {versions.map((entry, index) => {
              const entryVersion = str(entry["version"]) ?? "—";
              const changelog = str(entry["changelog"]);
              const current = entry["current"] === true;
              return (
                <li key={`${entryVersion}-${index}`}>
                  <code>{entryVersion}</code>
                  {current ? " (current)" : ""}
                  {changelog ? ` — ${changelog}` : ""}
                </li>
              );
            })}
          </ul>
        ) : version ? (
          <p>
            Version <code>{version}</code>
          </p>
        ) : (
          <p>No version information shown.</p>
        )}
      </section>

      {hasDataHandling ? (
        <section className="panel" aria-labelledby="preview-data-title">
          <h2 id="preview-data-title">Data handling</h2>
          <dl className="kv-list">
            <dt>Retention</dt>
            <dd>{str(dataHandling["retention"]) ?? "Not shown"}</dd>
            <dt>Shared with third parties</dt>
            <dd>
              {dataHandling["thirdPartySharing"] === true
                ? "Yes"
                : dataHandling["thirdPartySharing"] === false
                  ? "No"
                  : "Not shown"}
            </dd>
            {strArr(dataHandling["sharedWith"]).length > 0 ? (
              <>
                <dt>Shared with</dt>
                <dd>{strArr(dataHandling["sharedWith"]).join(", ")}</dd>
              </>
            ) : null}
            <dt>Used for training</dt>
            <dd>
              {dataHandling["usedForTraining"] === true
                ? "Yes"
                : dataHandling["usedForTraining"] === false
                  ? "No"
                  : "Not shown"}
            </dd>
          </dl>
        </section>
      ) : null}

      <section className="panel" aria-labelledby="preview-links-title">
        <h2 id="preview-links-title">Links</h2>
        <dl className="kv-list">
          {linkRows.map((row) => {
            const url = httpsUrl(row.value);
            const raw = str(row.value);
            return (
              <Fragment key={row.label}>
                <dt>{row.label}</dt>
                <dd>
                  {url ? (
                    <a href={url} rel="noreferrer">
                      {url}
                    </a>
                  ) : raw ? (
                    raw
                  ) : (
                    "Not shown"
                  )}
                </dd>
              </Fragment>
            );
          })}
        </dl>
      </section>
    </>
  );
}
