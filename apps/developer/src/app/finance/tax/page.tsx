"use client";

/**
 * /finance/tax (D9): KYB verification status. Payouts stay blocked until
 * verification completes; when verification is not configured in this
 * deployment that is stated plainly instead of implying a form will fix it.
 * Tax forms are not collected here.
 */

import { useEffect, useState } from "react";
import { Badge, Button } from "@agentstore/ui";
import type { StatusTone } from "@agentstore/ui";
import { isUnavailableError, problemMessage, readStoredOrgId } from "@/lib/devApi";
import { getKybStatus, type KybStatus } from "@/lib/financeApi";
import { EmptyState } from "@/components/EmptyState";

function stateLabel(value: string): string {
  const spaced = value.replace(/[_-]+/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function stateTone(value: string): StatusTone {
  const normalized = value.toLowerCase();
  if (normalized === "verified" || normalized === "approved") return "success";
  if (normalized === "pending" || normalized === "in_progress" || normalized === "submitted") {
    return "warning";
  }
  if (
    normalized === "rejected" ||
    normalized === "failed" ||
    normalized === "revoked" ||
    normalized === "suspended"
  ) {
    return "danger";
  }
  return "neutral";
}

export default function TaxPage() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);

  const [kyb, setKyb] = useState<KybStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  async function loadKyb(id: string) {
    setLoading(true);
    setUnavailable(null);
    setLoadError(null);
    try {
      setKyb(await getKybStatus(id));
    } catch (error) {
      setKyb(null);
      if (isUnavailableError(error)) {
        setUnavailable(
          `${problemMessage(error)} Verification status could not be loaded.`,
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
    setOrgChecked(true);
    if (stored) {
      void loadKyb(stored);
    }
    // Mount-only org read, mirroring other portal pages.
  }, []);

  if (!orgChecked) {
    return (
      <>
        <h1>Tax and verification</h1>
        <p role="status">Loading verification status…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <EmptyState
        title="Tax and verification"
        description="Select or create an organization first. No organization is stored in this browser yet, so verification status cannot be loaded."
        actionHref="/join"
        actionLabel="Select or create an organization"
      />
    );
  }

  return (
    <>
      <div className="agents-header">
        <div>
          <h1>Tax and verification</h1>
          <p>
            Business verification (KYB) status for your organization. Payouts
            stay blocked until verification is complete.
          </p>
        </div>
        <p>
          <a href="/finance">Back to finance</a>
        </p>
      </div>

      {unavailable ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Finance service not connected yet</p>
          <p>{unavailable}</p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => void loadKyb(orgId)}
          >
            Try again
          </Button>
        </div>
      ) : null}

      {loadError ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Verification status could not be loaded</p>
          <p>{loadError}</p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => void loadKyb(orgId)}
          >
            Try again
          </Button>
        </div>
      ) : null}

      {loading ? <p role="status">Loading verification status…</p> : null}

      {!loading && !unavailable && !loadError && kyb ? (
        <section className="panel" aria-labelledby="kyb-title">
          <h2 id="kyb-title">KYB verification</h2>

          {kyb.configured === false ? (
            <p className="notice" role="alert">
              KYB verification is not configured in this deployment — payouts
              stay blocked until verification completes.
            </p>
          ) : null}

          <dl className="kv-list">
            <dt>Verification state</dt>
            <dd>
              <Badge tone={stateTone(kyb.verificationState)}>
                {stateLabel(kyb.verificationState)}
              </Badge>
            </dd>
            <dt>Configured in this deployment</dt>
            <dd>{kyb.configured ? "Yes" : "No"}</dd>
            <dt>Provider</dt>
            <dd>{kyb.provider ?? "Not reported"}</dd>
          </dl>

          {kyb.note ? <p className="field-note">{kyb.note}</p> : null}

          {kyb.configured && kyb.verificationState.toLowerCase() === "verified" ? (
            <p className="notice notice-success" role="status">
              Verification is complete. Payouts are no longer blocked on KYB
              grounds (in test-mode this deployment no real money moves).
            </p>
          ) : kyb.configured ? (
            <p className="field-note">
              Verification is not complete yet, so payout requests will be
              blocked until it finishes. If the state above is wrong, refresh
              or contact support.
            </p>
          ) : null}
        </section>
      ) : null}

      <section className="panel" aria-labelledby="tax-forms-title">
        <h2 id="tax-forms-title">Tax forms</h2>
        <p>
          Tax forms are not collected here. Do not enter tax identification
          numbers or other tax documents in this portal — if tax forms are
          needed before a real payout, that step will be announced separately
          once a real payout provider is approved.
        </p>
        <p>
          <a href="/finance/payouts">View payouts</a>
        </p>
      </section>
    </>
  );
}
