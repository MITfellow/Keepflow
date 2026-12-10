"use client";

/**
 * /join multi-step flow (D1 UI). Contract-first against /dev/v1:
 *  1 Account        POST /v1/auth/signup {name,email,password} (reconciled
 *                   with apps/api/src/routes/auth.ts; password min 12)
 *  2 Two-factor     POST /dev/v1/me/two-factor/setup|confirm
 *  3 Organization   local form (created in step 5)
 *  4 Verification   POST /dev/v1/domain-verifications | /dev/v1/organizations/{id}/domains
 *  5 Review         POST /dev/v1/organizations
 *
 * Honesty rules: a 404/501/network failure shows "Organization service not
 * connected yet", disables that step's submit with a stated reason, and
 * never advances the flow. Nothing is marked done locally unless the API
 * confirmed it. Field errors from problem+json `fields[]` map to fields.
 *
 * ASSUMPTIONS for the coordinator to reconcile with the backend agent:
 * A1 Account creation uses the existing platform signup
 *    POST /v1/auth/signup {name,email,password} (password min 12, session
 *    cookie set on 201) — reconciled with apps/api/src/routes/auth.ts while
 *    the backend agent was landing D1. Its errors use the legacy
 *    {error:{code,message}} envelope, handled in devApi.ts.
 * A2 two-factor setup responds {secret|manualEntryKey, otpauthUri|otpauthUrl,
 *    recoveryCodes?}; confirm takes {token} and responds {recoveryCodes?}.
 * A3 Pre-org domain challenge: POST /dev/v1/domain-verifications {domain} and
 *    POST /dev/v1/domain-verifications/{domain}/verify. When an org id is
 *    already known we use the OpenAPI org paths instead:
 *    POST /dev/v1/organizations/{orgId}/domains {domain} and
 *    POST /dev/v1/organizations/{orgId}/domains/{domain}/verify,
 *    responding {domain, txtRecordName?, txtRecord?, httpFilePath?, expiresAt?}
 *    and {domain, state: verified|failed}.
 * A4 POST /dev/v1/organizations: landed backend accepts {name, slug?,
 *    countryRegion?, country?, type?} (devOrgs.ts CreateOrgSchema) — it has
 *    NO description field today, so the step-3 description is sent but
 *    stripped server-side; coordinator to add it to the schema or drop the
 *    field. Slug "taken" has no dedicated check endpoint: availability is
 *    only known from the create 409.
 */

import { useEffect, useRef, useState } from "react";
import {
  Button,
  Checkbox,
  QrCode,
  Select,
  TextArea,
  TextField,
} from "@agentstore/ui";
import {
  DevApiError,
  asRecord,
  devApiRequest,
  fieldMessage,
  isUnavailableError,
  newIdempotencyKey,
  pickString,
  pickStringArray,
  problemMessage,
  readStoredOrgId,
  storeOrgId,
  type OrganizationSummary,
} from "@/lib/devApi";
import { DEMO_LOGIN_ENABLED, demoLogin } from "@/lib/demoLogin";

const STEP_TITLES = [
  "Account",
  "Two-factor authentication",
  "Organization",
  "Verification",
  "Review",
] as const;

const STEP_ANCHORS: Record<string, number> = {
  account: 1,
  "two-factor": 2,
  organization: 3,
  verification: 4,
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const COUNTRY_RE = /^[A-Za-z]{2}$/;
const DOMAIN_RE =
  /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

interface BlockedState {
  message: string;
}

function ServiceBanner({
  blocked,
  onRetry,
}: {
  blocked: BlockedState;
  onRetry: () => void;
}) {
  return (
    <div className="banner banner-danger" role="alert">
      <p className="banner-title">Organization service not connected yet</p>
      <p>{blocked.message}</p>
      <p>Submitting is disabled until the service responds.</p>
      <Button
        type="button"
        variant="secondary"
        size="large"
        onClick={onRetry}
      >
        Try again
      </Button>
    </div>
  );
}

function ErrorBanner({
  error,
  onDismiss,
}: {
  error: DevApiError;
  onDismiss: () => void;
}) {
  return (
    <div className="banner banner-danger" role="alert">
      <p className="banner-title">{error.title}</p>
      <p>{problemMessage(error)}</p>
      <Button
        type="button"
        variant="secondary"
        size="large"
        onClick={onDismiss}
      >
        Dismiss
      </Button>
    </div>
  );
}

interface DomainChallenge {
  domain: string;
  txtName?: string;
  txtValue?: string;
  httpFilePath?: string;
  httpFileUrl?: string;
  expiresAt?: string;
}

type DomainCheckState = "idle" | "checking" | "verified" | "failed";

export function JoinFlow() {
  const [step, setStep] = useState(1);
  const [createdOrg, setCreatedOrg] = useState<OrganizationSummary | null>(
    null,
  );

  // Step 1 — account
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [accountErrors, setAccountErrors] = useState<
    Partial<Record<"name" | "email" | "password" | "passwordConfirm", string>>
  >({});
  const [accountBusy, setAccountBusy] = useState(false);
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoError, setDemoError] = useState<string | null>(null);
  const [accountBlocked, setAccountBlocked] = useState<BlockedState | null>(
    null,
  );
  const accountKeyRef = useRef<string | null>(null);

  // Step 2 — two-factor
  const [totpSecret, setTotpSecret] = useState<string | null>(null);
  const [otpauthUri, setOtpauthUri] = useState<string | null>(null);
  const [setupRecoveryCodes, setSetupRecoveryCodes] = useState<string[]>([]);
  const [totpToken, setTotpToken] = useState("");
  const [totpTokenError, setTotpTokenError] = useState<string | undefined>(
    undefined,
  );
  const [twoFactorBusy, setTwoFactorBusy] = useState(false);
  const [twoFactorConfirmed, setTwoFactorConfirmed] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [recoveryAck, setRecoveryAck] = useState(false);
  const [twoFactorBlocked, setTwoFactorBlocked] =
    useState<BlockedState | null>(null);
  const [twoFactorError, setTwoFactorError] = useState<DevApiError | null>(
    null,
  );

  // Step 3 — organization details (created in step 5)
  const [orgName, setOrgName] = useState("");
  const [orgSlug, setOrgSlug] = useState("");
  const [orgCountry, setOrgCountry] = useState("");
  const [orgType, setOrgType] = useState("");
  const [orgDescription, setOrgDescription] = useState("");
  const [orgErrors, setOrgErrors] = useState<
    Partial<
      Record<"name" | "slug" | "country" | "type" | "description", string>
    >
  >({});
  const createKeyRef = useRef<string | null>(null);

  // Step 4 — domain verification
  const [domainInput, setDomainInput] = useState("");
  const [domainError, setDomainError] = useState<string | undefined>(undefined);
  const [challenge, setChallenge] = useState<DomainChallenge | null>(null);
  const [challengeBusy, setChallengeBusy] = useState(false);
  const [checkState, setCheckState] = useState<DomainCheckState>("idle");
  const [checkMessage, setCheckMessage] = useState<string | null>(null);
  const [verifiedDomain, setVerifiedDomain] = useState<string | null>(null);

  // Step 5 — review / create
  const [createBusy, setCreateBusy] = useState(false);
  const [createBlocked, setCreateBlocked] = useState<BlockedState | null>(
    null,
  );
  const [createError, setCreateError] = useState<DevApiError | null>(null);

  const headingRef = useRef<HTMLHeadingElement>(null);
  const mountedRef = useRef(false);

  // Overview links to /join anchors (#account, #two-factor, ...).
  useEffect(() => {
    const hash = window.location.hash.replace(/^#/, "");
    const target = STEP_ANCHORS[hash];
    if (target) {
      setStep(target);
    }
  }, []);

  // Move focus to the step heading on every step change (not on mount).
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    headingRef.current?.focus();
  }, [step, createdOrg]);

  function goToStep(next: number) {
    setStep(next);
  }

  function suggestSlug() {
    if (orgSlug.trim().length > 0) return;
    const derived = orgName
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60);
    if (derived.length >= 2) {
      setOrgSlug(derived);
    }
  }

  function onOrgFieldChange() {
    // A changed payload must not reuse the previous create attempt's key.
    createKeyRef.current = null;
  }

  /* ---------------- Step 1: account ---------------- */

  async function submitAccount(event: React.FormEvent) {
    event.preventDefault();
    const errors: typeof accountErrors = {};
    if (name.trim().length < 2) {
      errors.name = "Enter your full name.";
    }
    if (!EMAIL_RE.test(email.trim())) {
      errors.email = "Enter a valid email address.";
    }
    if (password.length < 12) {
      errors.password = "Use at least 12 characters.";
    }
    if (passwordConfirm !== password) {
      errors.passwordConfirm = "The two passwords do not match.";
    }
    setAccountErrors(errors);
    if (Object.keys(errors).length > 0) return;

    setAccountBusy(true);
    setAccountBlocked(null);
    accountKeyRef.current ??= newIdempotencyKey();
    try {
      await devApiRequest<unknown>("/v1/auth/signup", {
        method: "POST",
        body: {
          name: name.trim(),
          email: email.trim(),
          password,
        },
        idempotencyKey: accountKeyRef.current,
      });
      accountKeyRef.current = null;
      goToStep(2);
    } catch (error) {
      if (isUnavailableError(error)) {
        setAccountBlocked({
          message: `${problemMessage(error)} Your account was not created.`,
        });
      } else if (error instanceof DevApiError) {
        const fields = error.fields;
        const mapped: typeof accountErrors = {};
        const nameMsg = fieldMessage(fields, ["name"]);
        const emailMsg = fieldMessage(fields, ["email"]);
        const pwMsg = fieldMessage(fields, ["password"]);
        if (nameMsg) mapped.name = nameMsg;
        if (emailMsg) mapped.email = emailMsg;
        if (pwMsg) mapped.password = pwMsg;
        if (Object.keys(mapped).length > 0) {
          setAccountErrors(mapped);
        } else if (error.status === 409) {
          setAccountErrors({
            email:
              "An account with this email already exists. Sign in with it, then continue.",
          });
        } else {
          setAccountErrors({ email: problemMessage(error) });
        }
      } else {
        setAccountErrors({ email: problemMessage(error) });
      }
    } finally {
      setAccountBusy(false);
    }
  }

  /* ---------------- Step 2: two-factor ---------------- */

  async function setupTwoFactor() {
    setTwoFactorBusy(true);
    setTwoFactorBlocked(null);
    setTwoFactorError(null);
    setTotpTokenError(undefined);
    try {
      const raw = await devApiRequest<unknown>(
        "/dev/v1/me/two-factor/setup",
        { method: "POST" },
      );
      const record = asRecord(raw);
      const secret = pickString(record, [
        "secret",
        "manualEntryKey",
        "manualKey",
        "secretKey",
        "totpSecret",
      ]);
      setTotpSecret(secret ?? null);
      setOtpauthUri(
        pickString(record, ["otpauthUri", "otpauthUrl", "otpauth_uri"]) ??
          null,
      );
      setSetupRecoveryCodes(pickStringArray(record, ["recoveryCodes"]));
      setTwoFactorConfirmed(false);
      setRecoveryCodes([]);
      setRecoveryAck(false);
    } catch (error) {
      if (isUnavailableError(error)) {
        setTwoFactorBlocked({
          message: `${problemMessage(error)} Two-factor setup did not start.`,
        });
      } else if (error instanceof DevApiError) {
        setTwoFactorError(error);
      } else {
        setTwoFactorError(
          new DevApiError({
            status: 0,
            code: "unknown",
            title: "Two-factor setup failed",
            detail: problemMessage(error),
          }),
        );
      }
    } finally {
      setTwoFactorBusy(false);
    }
  }

  async function confirmTwoFactor(event: React.FormEvent) {
    event.preventDefault();
    const token = totpToken.replace(/\s+/g, "");
    if (!/^\d{6}$/.test(token)) {
      setTotpTokenError("Enter the 6-digit code from your authenticator app.");
      return;
    }
    setTwoFactorBusy(true);
    setTwoFactorBlocked(null);
    setTwoFactorError(null);
    setTotpTokenError(undefined);
    try {
      const raw = await devApiRequest<unknown>(
        "/dev/v1/me/two-factor/confirm",
        { method: "POST", body: { token } },
      );
      const record = asRecord(raw);
      const codes = pickStringArray(record, ["recoveryCodes"]);
      setRecoveryCodes(codes.length > 0 ? codes : setupRecoveryCodes);
      setTwoFactorConfirmed(true);
      setRecoveryAck(false);
    } catch (error) {
      if (isUnavailableError(error)) {
        setTwoFactorBlocked({
          message: `${problemMessage(error)} The code was not confirmed.`,
        });
      } else if (error instanceof DevApiError) {
        const mapped = fieldMessage(error.fields, ["token", "code"]);
        setTotpTokenError(
          mapped ??
            (error.status === 401 || error.status === 403
              ? "That code did not work. Check the code and try again."
              : problemMessage(error)),
        );
      } else {
        setTotpTokenError(problemMessage(error));
      }
    } finally {
      setTwoFactorBusy(false);
    }
  }

  /* ---------------- Step 3: organization ---------------- */

  function submitOrganization(event: React.FormEvent) {
    event.preventDefault();
    const errors: typeof orgErrors = {};
    if (orgName.trim().length < 2) {
      errors.name = "Enter your organization name.";
    }
    const slug = orgSlug.trim().toLowerCase();
    if (slug.length < 2 || slug.length > 60 || !SLUG_RE.test(slug)) {
      errors.slug =
        "Use 2 to 60 characters: lowercase letters, numbers, and hyphens. It cannot start or end with a hyphen.";
    }
    if (!COUNTRY_RE.test(orgCountry.trim())) {
      errors.country = "Enter a two-letter country code, for example US.";
    }
    if (orgDescription.length > 500) {
      errors.description = "Keep the description to 500 characters or fewer.";
    }
    setOrgErrors(errors);
    if (Object.keys(errors).length > 0) return;
    setOrgSlug(slug);
    goToStep(4);
  }

  /* ---------------- Step 4: domain verification ---------------- */

  function domainPaths(domain: string): { start: string; verify: string } {
    const orgId = readStoredOrgId();
    if (orgId) {
      return {
        start: `/dev/v1/organizations/${orgId}/domains`,
        verify: `/dev/v1/organizations/${orgId}/domains/${encodeURIComponent(domain)}/verify`,
      };
    }
    return {
      start: "/dev/v1/domain-verifications",
      verify: `/dev/v1/domain-verifications/${encodeURIComponent(domain)}/verify`,
    };
  }

  async function startDomainChallenge(event: React.FormEvent) {
    event.preventDefault();
    const domain = domainInput.trim().toLowerCase();
    if (!DOMAIN_RE.test(domain)) {
      setDomainError(
        "Enter a domain like example.com — no https://, no path, no port.",
      );
      return;
    }
    setDomainError(undefined);
    setChallenge(null);
    setCheckState("idle");
    setCheckMessage(null);
    setVerifiedDomain(null);
    setChallengeBusy(true);
    try {
      const raw = await devApiRequest<unknown>(domainPaths(domain).start, {
        method: "POST",
        body: { domain },
      });
      const record = asRecord(raw);
      setChallenge({
        domain: pickString(record, ["domain"]) ?? domain,
        txtName: pickString(record, [
          "txtRecordName",
          "txtName",
          "recordName",
          "dnsName",
        ]),
        txtValue: pickString(record, [
          "txtRecordValue",
          "txtRecord",
          "recordValue",
          "value",
          "verificationToken",
          "token",
        ]),
        httpFilePath: pickString(record, [
          "httpFilePath",
          "httpPath",
          "filePath",
          "httpsFilePath",
        ]),
        httpFileUrl: pickString(record, ["httpFileUrl", "fileUrl", "httpsFileUrl"]),
        expiresAt: pickString(record, ["expiresAt", "expires_at"]),
      });
    } catch (error) {
      if (isUnavailableError(error)) {
        setCheckMessage(
          `${problemMessage(error)} No verification challenge was issued. You can continue without verifying now and verify a domain later.`,
        );
      } else if (error instanceof DevApiError) {
        setDomainError(
          fieldMessage(error.fields, ["domain"]) ?? problemMessage(error),
        );
      } else {
        setDomainError(problemMessage(error));
      }
    } finally {
      setChallengeBusy(false);
    }
  }

  async function checkDomainStatus() {
    if (!challenge) return;
    setCheckState("checking");
    setCheckMessage(null);
    try {
      const raw = await devApiRequest<unknown>(
        domainPaths(challenge.domain).verify,
        { method: "POST" },
      );
      const record = asRecord(raw);
      const state = pickString(record, ["state", "status"]);
      if (state === "verified") {
        setCheckState("verified");
        setVerifiedDomain(challenge.domain);
        setCheckMessage(
          `Status: verified. ${challenge.domain} is verified for your organization.`,
        );
      } else {
        setCheckState("failed");
        setCheckMessage(
          "Status: not verified yet. DNS and HTTPS checks can take a little while to appear. Check that the record name and value match exactly, then check again.",
        );
      }
    } catch (error) {
      setCheckState("failed");
      setCheckMessage(
        isUnavailableError(error)
          ? `${problemMessage(error)} The domain was not checked. You can continue without verifying now.`
          : `The check did not complete: ${problemMessage(error)} Check the record name and value exactly, wait a moment for DNS changes to appear, then check again.`,
      );
    }
  }

  /* ---------------- Step 5: review + create ---------------- */

  async function createOrganization() {
    setCreateBusy(true);
    setCreateBlocked(null);
    setCreateError(null);
    createKeyRef.current ??= newIdempotencyKey();
    try {
      const raw = await devApiRequest<unknown>("/dev/v1/organizations", {
        method: "POST",
        body: {
          name: orgName.trim(),
          slug: orgSlug.trim().toLowerCase(),
          countryRegion: orgCountry.trim().toUpperCase(),
          ...(orgType ? { type: orgType } : {}),
          ...(orgDescription.trim()
            ? { description: orgDescription.trim() }
            : {}),
        },
        idempotencyKey: createKeyRef.current,
      });
      const record = asRecord(raw);
      const org: OrganizationSummary = {
        id: pickString(record, ["id"]) ?? "",
        name: pickString(record, ["name"]) ?? orgName.trim(),
        slug: pickString(record, ["slug"]) ?? orgSlug.trim(),
        countryRegion:
          pickString(record, ["countryRegion", "country_region"]) ??
          orgCountry.trim().toUpperCase(),
        status: pickString(record, ["status"]),
        verificationState: pickString(record, [
          "verificationState",
          "verification_state",
        ]),
        createdAt: pickString(record, ["createdAt", "created_at"]),
      };
      if (org.id) {
        storeOrgId(org.id, org.slug);
      }
      setCreatedOrg(org);
    } catch (error) {
      if (isUnavailableError(error)) {
        setCreateBlocked({
          message: `${problemMessage(error)} Your organization was not created.`,
        });
      } else if (error instanceof DevApiError && error.status === 409) {
        const slugMessage = fieldMessage(error.fields, ["slug"]);
        setOrgErrors({
          slug:
            slugMessage ??
            "That slug is already in use. Choose a different slug.",
        });
        goToStep(3);
      } else if (error instanceof DevApiError) {
        const fields = error.fields;
        const mapped: typeof orgErrors = {};
        const nameMsg = fieldMessage(fields, ["name"]);
        const slugMsg = fieldMessage(fields, ["slug"]);
        const countryMsg = fieldMessage(fields, [
          "countryRegion",
          "country_region",
          "country",
        ]);
        const typeMsg = fieldMessage(fields, ["type"]);
        if (nameMsg) mapped.name = nameMsg;
        if (slugMsg) mapped.slug = slugMsg;
        if (countryMsg) mapped.country = countryMsg;
        if (typeMsg) mapped.type = typeMsg;
        if (Object.keys(mapped).length > 0) {
          setOrgErrors(mapped);
          goToStep(3);
        } else {
          setCreateError(error);
        }
      } else {
        setCreateError(
          new DevApiError({
            status: 0,
            code: "unknown",
            title: "Organization was not created",
            detail: problemMessage(error),
          }),
        );
      }
    } finally {
      setCreateBusy(false);
    }
  }

  const stepHeading = createdOrg
    ? "Organization created"
    : STEP_TITLES[step - 1];

  return (
    <div>
      <h1>Join the Developer Portal</h1>

      <p id="join-step-progress" className="field-note">
        Step {step} of 5: {stepHeading}
      </p>
      <p className="visually-hidden" role="status" aria-live="polite">
        Step {step} of 5: {stepHeading}
      </p>
      <ol className="step-progress" aria-label="Join steps">
        {STEP_TITLES.map((title, index) => {
          const n = index + 1;
          const isCurrent = n === step && !createdOrg;
          const isDone = n < step || Boolean(createdOrg);
          const stateClass = isCurrent
            ? " is-current"
            : isDone
              ? " is-done"
              : " is-upcoming";
          return (
            <li
              key={title}
              className={`step-progress-item${stateClass}`}
              aria-current={isCurrent ? "step" : undefined}
            >
              Step {n}: {title}
              {isCurrent
                ? " — current step"
                : isDone
                  ? " — done"
                  : " — upcoming"}
            </li>
          );
        })}
      </ol>

      <p className="field-note auth-account-note">
        <strong>One account across AgentStore.</strong> The storefront and
        Developer Portal (<code>/join</code>) use the same sign-in.
      </p>

      {createdOrg ? (
        <section className="panel" aria-labelledby="join-created-title">
          <h2 id="join-created-title" ref={headingRef} tabIndex={-1}>
            Organization created
          </h2>
          <p>
            <strong>{createdOrg.name}</strong>
            {createdOrg.slug ? (
              <>
                {" "}
                (<code>{createdOrg.slug}</code>)
              </>
            ) : null}{" "}
            was created. It is not verified yet — verification status is shown
            in organization settings and changes only through the verification
            process.
          </p>
          <div className="join-actions">
            <a className="button button-primary" href="/settings/members">
              Invite members
            </a>
            <a className="button button-secondary-local" href="/">
              Go to Overview
            </a>
          </div>
        </section>
      ) : null}

      {!createdOrg && step === 1 ? (
        <section className="panel" id="account" aria-labelledby="step1-title">
          <h2 id="step1-title" ref={headingRef} tabIndex={-1}>
            Step 1: Create your account
          </h2>
          <p>Your account signs you in to the Developer Portal.</p>
          {DEMO_LOGIN_ENABLED ? (
            <div className="demo-login-panel">
              <p>
                <strong>Just looking?</strong> Open the demo organization
                instantly — signed in as the demo developer, org selected,
                with a sample agent ready. Local demo only.
              </p>
              <Button
                type="button"
                size="large"
                loading={demoBusy}
                onClick={async () => {
                  setDemoBusy(true);
                  setDemoError(null);
                  try {
                    await demoLogin();
                    window.location.href = "/agents";
                  } catch (err) {
                    setDemoError(problemMessage(err));
                    setDemoBusy(false);
                  }
                }}
              >
                Demo login — explore as developer
              </Button>
              {demoError ? (
                <p className="action-reason" role="alert">
                  {demoError}
                </p>
              ) : null}
            </div>
          ) : null}
          {accountBlocked ? (
            <ServiceBanner
              blocked={accountBlocked}
              onRetry={() => setAccountBlocked(null)}
            />
          ) : null}
          <form className="form-stack" onSubmit={submitAccount} noValidate>
            <TextField
              id="account-name"
              label="Full name"
              required
              autoComplete="name"
              value={name}
              error={accountErrors.name}
              onChange={(e) => {
                setName(e.target.value);
                accountKeyRef.current = null;
              }}
            />
            <TextField
              id="account-email"
              label="Email"
              type="email"
              required
              autoComplete="email"
              value={email}
              error={accountErrors.email}
              hint="You will use this email to sign in."
              onChange={(e) => {
                setEmail(e.target.value);
                accountKeyRef.current = null;
              }}
            />
            <TextField
              id="account-password"
              label="Password"
              type="password"
              required
              autoComplete="new-password"
              value={password}
              error={accountErrors.password}
              hint="Use at least 12 characters."
              onChange={(e) => {
                setPassword(e.target.value);
                accountKeyRef.current = null;
              }}
            />
            <TextField
              id="account-password-confirm"
              label="Confirm password"
              type="password"
              required
              autoComplete="new-password"
              value={passwordConfirm}
              error={accountErrors.passwordConfirm}
              onChange={(e) => {
                setPasswordConfirm(e.target.value);
                accountKeyRef.current = null;
              }}
            />
            <div className="join-actions">
              <Button
                type="submit"
                size="large"
                loading={accountBusy}
                disabled={Boolean(accountBlocked)}
                aria-describedby={
                  accountBlocked ? "account-blocked-reason" : undefined
                }
              >
                Continue
              </Button>
              {accountBlocked ? (
                <span className="action-reason" id="account-blocked-reason">
                  Disabled until the organization service responds. Use
                  “Try again” above.
                </span>
              ) : null}
            </div>
          </form>
        </section>
      ) : null}

      {!createdOrg && step === 2 ? (
        <section
          className="panel"
          id="two-factor"
          aria-labelledby="step2-title"
        >
          <h2 id="step2-title" ref={headingRef} tabIndex={-1}>
            Step 2: Turn on two-factor authentication
          </h2>
          <p>
            Use an authenticator app on your phone. After you confirm a
            6-digit code, you will receive recovery codes — save them
            somewhere safe. They are shown only once.
          </p>
          {twoFactorBlocked ? (
            <ServiceBanner
              blocked={twoFactorBlocked}
              onRetry={() => setTwoFactorBlocked(null)}
            />
          ) : null}
          {twoFactorError ? (
            <ErrorBanner
              error={twoFactorError}
              onDismiss={() => setTwoFactorError(null)}
            />
          ) : null}

          {!totpSecret ? (
            <div className="join-actions">
              <Button
                type="button"
                size="large"
                loading={twoFactorBusy}
                disabled={Boolean(twoFactorBlocked)}
                onClick={() => void setupTwoFactor()}
              >
                Set up authenticator app
              </Button>
              {twoFactorBlocked ? (
                <span className="action-reason">
                  Disabled until the organization service responds.
                </span>
              ) : null}
            </div>
          ) : (
            <>
              <div className="totp-setup">
                {otpauthUri ? (
                  <div className="totp-qr-card">
                    <QrCode
                      value={otpauthUri}
                      className="totp-qr"
                      ariaLabel={`QR code to add two-factor authentication${
                        email.trim() ? ` for ${email.trim()}` : ""
                      } to your authenticator app`}
                    />
                  </div>
                ) : (
                  <p className="notice" role="status">
                    QR code unavailable — the service did not return a setup
                    link. Use the manual key below instead.
                  </p>
                )}
                <ol className="instruction-list auth-steps">
                  <li>Open your authenticator app</li>
                  <li>
                    Tap <strong>+</strong> then “Scan a QR code”
                  </li>
                  <li>Point your camera at this code</li>
                  <li>Enter the 6-digit code below</li>
                </ol>
                {otpauthUri ? (
                  <p className="totp-deep-link">
                    <a
                      className="button button-secondary-local"
                      href={otpauthUri}
                    >
                      Open in authenticator app
                    </a>
                  </p>
                ) : null}
                <details className="totp-manual">
                  <summary>Enter code manually instead</summary>
                  <p>
                    In your authenticator app, choose “Enter a setup key
                    manually” and enter this key:
                    <span className="record-block" role="note">
                      <code>{totpSecret}</code>
                    </span>
                  </p>
                  {otpauthUri ? (
                    <p>
                      Setup link:
                      <span className="record-block">
                        <code>{otpauthUri}</code>
                      </span>
                    </p>
                  ) : null}
                </details>
              </div>

              {!twoFactorConfirmed ? (
                <form className="form-stack" onSubmit={confirmTwoFactor} noValidate>
                  <TextField
                    id="totp-token"
                    label="6-digit code from your app"
                    required
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={totpToken}
                    error={totpTokenError}
                    hint="Enter the current code shown in your authenticator app."
                    onChange={(e) => setTotpToken(e.target.value)}
                  />
                  <div className="join-actions">
                    <Button
                      type="submit"
                      size="large"
                      loading={twoFactorBusy}
                      disabled={Boolean(twoFactorBlocked)}
                    >
                      Confirm code
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      size="large"
                      disabled={twoFactorBusy}
                      onClick={() => void setupTwoFactor()}
                    >
                      Start setup again
                    </Button>
                  </div>
                </form>
              ) : (
                <>
                  {recoveryCodes.length > 0 ? (
                    <>
                      <p>
                        <strong>Your recovery codes.</strong> Save these now.
                        Each code can be used once if you lose access to your
                        authenticator app. They will not be shown again.
                      </p>
                      <ul className="recovery-grid">
                        {recoveryCodes.map((code) => (
                          <li key={code}>
                            <code>{code}</code>
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : (
                    <p className="notice" role="status">
                      Two-factor is confirmed, but the service did not return
                      recovery codes in this step. The codes are normally
                      shown once after confirmation — contact support if you
                      cannot find yours.
                    </p>
                  )}
                  <Checkbox
                    id="recovery-ack"
                    label="I saved these recovery codes somewhere safe"
                    required
                    checked={recoveryAck}
                    onChange={(e) => setRecoveryAck(e.target.checked)}
                  />
                </>
              )}
            </>
          )}

          <div className="join-actions">
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => goToStep(1)}
            >
              Back
            </Button>
            <Button
              type="button"
              size="large"
              disabled={!twoFactorConfirmed || !recoveryAck}
              aria-describedby={
                !twoFactorConfirmed || !recoveryAck
                  ? "step2-continue-reason"
                  : undefined
              }
              onClick={() => goToStep(3)}
            >
              Continue
            </Button>
            {!twoFactorConfirmed || !recoveryAck ? (
              <span className="action-reason" id="step2-continue-reason">
                {twoFactorConfirmed
                  ? "Confirm that you saved your recovery codes to continue."
                  : "Confirm a code from your authenticator app to continue."}
              </span>
            ) : null}
          </div>
        </section>
      ) : null}

      {!createdOrg && step === 3 ? (
        <section
          className="panel"
          id="organization"
          aria-labelledby="step3-title"
        >
          <h2 id="step3-title" ref={headingRef} tabIndex={-1}>
            Step 3: Create or join an organization
          </h2>
          <p>
            Your organization owns your agents, releases, and settings. This
            creates a new organization. If someone already invited you, use
            the invitation link from your email instead.
          </p>
          <form className="form-stack" onSubmit={submitOrganization} noValidate>
            <TextField
              id="org-name"
              label="Organization name"
              required
              autoComplete="organization"
              value={orgName}
              error={orgErrors.name}
              onChange={(e) => {
                setOrgName(e.target.value);
                onOrgFieldChange();
              }}
              onBlur={suggestSlug}
            />
            <TextField
              id="org-slug"
              label="Slug (web address name)"
              required
              value={orgSlug}
              error={orgErrors.slug}
              hint={
                orgSlug.trim().length >= 2 && !orgErrors.slug
                  ? "Availability is checked when you create the organization. If it is taken, you will be brought back here to choose another."
                  : "Lowercase letters, numbers, and hyphens. 2 to 60 characters."
              }
              onChange={(e) => {
                setOrgSlug(e.target.value.toLowerCase());
                onOrgFieldChange();
              }}
            />
            <TextField
              id="org-country"
              label="Country"
              required
              value={orgCountry}
              error={orgErrors.country}
              hint="Two-letter country code, for example US or GB."
              onChange={(e) => {
                setOrgCountry(e.target.value.toUpperCase());
                onOrgFieldChange();
              }}
            />
            <Select
              id="org-type"
              label="Organization type"
              value={orgType}
              error={orgErrors.type}
              hint="Optional. Helps us apply the right legal checks."
              onChange={(e) => {
                setOrgType(e.target.value);
                onOrgFieldChange();
              }}
            >
              <option value="">Not specified</option>
              <option value="company">Company</option>
              <option value="nonprofit">Nonprofit</option>
              <option value="individual">Individual</option>
              <option value="other">Other</option>
            </Select>
            <TextArea
              id="org-description"
              label="Description"
              value={orgDescription}
              error={orgErrors.description}
              hint="Optional. One or two sentences. Shown only inside your organization for now."
              maxLength={500}
              showCounter
              onChange={(e) => {
                setOrgDescription(e.target.value);
                onOrgFieldChange();
              }}
            />
            <div className="join-actions">
              <Button
                type="button"
                variant="secondary"
                size="large"
                onClick={() => goToStep(2)}
              >
                Back
              </Button>
              <Button type="submit" size="large">
                Continue
              </Button>
            </div>
          </form>
        </section>
      ) : null}

      {!createdOrg && step === 4 ? (
        <section
          className="panel"
          id="verification"
          aria-labelledby="step4-title"
        >
          <h2 id="step4-title" ref={headingRef} tabIndex={-1}>
            Step 4: Verify your domain (optional now)
          </h2>
          <p>
            Proving you control a domain unlocks domain-based sign-in features
            later. You can verify now or later in settings — your
            organization is not verified until the records below check out.
          </p>
          <form className="form-stack" onSubmit={startDomainChallenge} noValidate>
            <TextField
              id="domain-input"
              label="Domain"
              required
              value={domainInput}
              error={domainError}
              hint="Example: example.com — no https://, no path, no port."
              onChange={(e) => setDomainInput(e.target.value)}
            />
            <div className="join-actions">
              <Button type="submit" size="large" loading={challengeBusy}>
                Get verification records
              </Button>
            </div>
          </form>

          {challenge ? (
            <div className="challenge-block">
              <h3>Records to add for {challenge.domain}</h3>
              <dl className="kv-list">
                <dt>DNS TXT record name</dt>
                <dd>
                  <span className="record-block">
                    <code>
                      {challenge.txtName ??
                        "The service did not return a TXT record name."}
                    </code>
                  </span>
                </dd>
                <dt>DNS TXT record value</dt>
                <dd>
                  <span className="record-block">
                    <code>
                      {challenge.txtValue ??
                        "The service did not return a TXT record value."}
                    </code>
                  </span>
                </dd>
                <dt>HTTPS file path</dt>
                <dd>
                  <span className="record-block">
                    <code>
                      {challenge.httpFilePath ??
                        challenge.httpFileUrl ??
                        "The service did not return an HTTPS file option."}
                    </code>
                  </span>
                </dd>
                {challenge.expiresAt ? (
                  <>
                    <dt>Challenge expires</dt>
                    <dd>{challenge.expiresAt}</dd>
                  </>
                ) : null}
              </dl>
              <p>
                Add the DNS TXT record at your domain registrar, or place the
                file at the HTTPS path above. Then check the status.
              </p>
              <div className="join-actions">
                <Button
                  type="button"
                  size="large"
                  loading={checkState === "checking"}
                  onClick={() => void checkDomainStatus()}
                >
                  Check status
                </Button>
              </div>
            </div>
          ) : null}

          {checkMessage ? (
            <p
              className={
                checkState === "verified" ? "notice notice-success" : "notice"
              }
              role={checkState === "verified" ? "status" : "alert"}
            >
              {checkMessage}
            </p>
          ) : null}

          <div className="join-actions">
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => goToStep(3)}
            >
              Back
            </Button>
            <Button type="button" size="large" onClick={() => goToStep(5)}>
              Continue
            </Button>
            <span className="action-reason">
              {verifiedDomain
                ? `${verifiedDomain} is verified.`
                : "Continuing now leaves the domain unverified. You can verify later."}
            </span>
          </div>
        </section>
      ) : null}

      {!createdOrg && step === 5 ? (
        <section className="panel" aria-labelledby="step5-title">
          <h2 id="step5-title" ref={headingRef} tabIndex={-1}>
            Step 5: Review and create your organization
          </h2>
          {createBlocked ? (
            <ServiceBanner
              blocked={createBlocked}
              onRetry={() => setCreateBlocked(null)}
            />
          ) : null}
          {createError ? (
            <ErrorBanner
              error={createError}
              onDismiss={() => setCreateError(null)}
            />
          ) : null}
          <dl className="kv-list">
            <dt>Your name</dt>
            <dd>{name.trim() || "—"}</dd>
            <dt>Email</dt>
            <dd>{email.trim() || "—"}</dd>
            <dt>Two-factor authentication</dt>
            <dd>
              {twoFactorConfirmed
                ? "Confirmed with recovery codes saved"
                : "Not confirmed"}
            </dd>
            <dt>Organization name</dt>
            <dd>{orgName.trim() || "—"}</dd>
            <dt>Slug</dt>
            <dd>
              {orgSlug.trim() ? <code>{orgSlug.trim()}</code> : "—"}
            </dd>
            <dt>Country</dt>
            <dd>{orgCountry.trim().toUpperCase() || "—"}</dd>
            <dt>Organization type</dt>
            <dd>{orgType || "Not specified"}</dd>
            <dt>Description</dt>
            <dd>{orgDescription.trim() || "None"}</dd>
            <dt>Domain</dt>
            <dd>
              {verifiedDomain
                ? `${verifiedDomain} — verified`
                : "Not verified yet"}
            </dd>
          </dl>
          <p>
            Creating the organization makes you its owner. Your organization
            starts unverified; publishing to the store requires verification
            and accepted agreements.
          </p>
          <div className="join-actions">
            <Button
              type="button"
              variant="secondary"
              size="large"
              onClick={() => goToStep(4)}
            >
              Back
            </Button>
            <Button
              type="button"
              size="large"
              loading={createBusy}
              disabled={Boolean(createBlocked)}
              aria-describedby={
                createBlocked ? "create-blocked-reason" : undefined
              }
              onClick={() => void createOrganization()}
            >
              Create organization
            </Button>
            {createBlocked ? (
              <span className="action-reason" id="create-blocked-reason">
                Disabled until the organization service responds. Use “Try
                again” above.
              </span>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  );
}
