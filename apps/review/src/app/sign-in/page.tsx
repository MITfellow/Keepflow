"use client";

/**
 * Reviewer session state (D6). Probes GET /dev/v1/review/queue to derive
 * enrollment/SSO status from the service's own refusals — this page never
 * claims a tier or enrollment the server did not confirm. Hardware-key
 * registration happens here for an enrolled SSO session.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import {
  HardwareKeyError,
  getQueue,
  isUnavailableError,
  problemCode,
  problemMessage,
  registerHardwareKey,
} from "@/lib/reviewApi";

type SessionState =
  | "checking"
  | "enrolled"
  | "not_enrolled"
  | "sso_required"
  | "hardware_invalid"
  | "unavailable"
  | "error";

export default function SignInPage() {
  const [state, setState] = useState<SessionState>("checking");
  const [message, setMessage] = useState<string | null>(null);
  const [registerBusy, setRegisterBusy] = useState(false);
  const [registerMessage, setRegisterMessage] = useState<string | null>(null);

  const check = useCallback(async () => {
    setState("checking");
    setMessage(null);
    try {
      await getQueue();
      setState("enrolled");
    } catch (caught) {
      const code = problemCode(caught);
      if (code === "reviewer_not_enrolled") {
        setState("not_enrolled");
      } else if (code === "reviewer_sso_required") {
        setState("sso_required");
      } else if (code === "hardware_key_invalid") {
        setState("hardware_invalid");
      } else if (isUnavailableError(caught)) {
        setState("unavailable");
        setMessage(problemMessage(caught));
      } else {
        setState("error");
        setMessage(problemMessage(caught));
      }
    }
  }, []);

  useEffect(() => {
    void check();
  }, [check]);

  async function handleRegister() {
    setRegisterBusy(true);
    setRegisterMessage(null);
    try {
      await registerHardwareKey();
      setRegisterMessage("Hardware key registered. Checking session…");
      await check();
    } catch (caught) {
      setRegisterMessage(
        caught instanceof HardwareKeyError
          ? caught.message
          : problemMessage(caught),
      );
    } finally {
      setRegisterBusy(false);
    }
  }

  return (
    <div className="page">
      <h1>Sign in</h1>
      <p role="status" aria-live="polite">
        {state === "checking" ? "Checking reviewer session…" : ""}
      </p>

      <section className="panel" aria-labelledby="session-heading">
        <h2 id="session-heading">Reviewer session</h2>
        {state === "enrolled" ? (
          <>
            <p>
              This session can read the review queue. Hardware-key step-up is
              still prompted before every decision, strike, appeal ruling,
              and rollout change, and senior-tier actions are checked
              server-side per case (for example, widening submissions).
            </p>
            <p>
              <Link href="/">Go to the review queue</Link>
            </p>
          </>
        ) : null}
        {state === "not_enrolled" ? (
          <>
            <p>
              You are signed in, but no hardware key is enrolled for this
              reviewer session. Register a key below; the browser will prompt
              you, and nothing is enrolled without that prompt.
            </p>
            <p>
              <button
                type="button"
                className="btn btn-primary"
                disabled={registerBusy}
                onClick={() => void handleRegister()}
              >
                {registerBusy
                  ? "Waiting for hardware key…"
                  : "Register hardware key"}
              </button>
            </p>
          </>
        ) : null}
        {state === "sso_required" ? (
          <p>
            This is not a reviewer SSO session. Sign in through your
            organization identity provider as a reviewer, then check again.
            A password-only or admin-flag session is never accepted here.
          </p>
        ) : null}
        {state === "hardware_invalid" ? (
          <>
            <p>
              The service rejected the hardware-key proof for this session.
              Re-register a key below, or sign in again with reviewer SSO.
            </p>
            <p>
              <button
                type="button"
                className="btn btn-primary"
                disabled={registerBusy}
                onClick={() => void handleRegister()}
              >
                {registerBusy
                  ? "Waiting for hardware key…"
                  : "Re-register hardware key"}
              </button>
            </p>
          </>
        ) : null}
        {state === "unavailable" ? (
          <p>
            The review service could not be reached ({message ?? "unavailable"}
            ). Session status is unknown — nothing here claims you are signed
            in or enrolled.
          </p>
        ) : null}
        {state === "error" ? (
          <p role="alert">{message}</p>
        ) : null}
        {registerMessage ? <p role="alert">{registerMessage}</p> : null}
        <p>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={state === "checking" || registerBusy}
            onClick={() => void check()}
          >
            Check again
          </button>
        </p>
      </section>

      <section aria-labelledby="operator-heading">
        <h2 id="operator-heading">For operators</h2>
        <ul>
          <li>
            Do not deploy this app publicly or on a shared host until SSO,
            hardware-key enrollment, and internal-only network policy are in
            place — see the README.
          </li>
          <li>
            Every <code>/dev/v1</code> review call proves SSO enrollment and,
            for mutations, a fresh WebAuthn assertion server-side. There is
            no admin-flag shortcut.
          </li>
          <li>
            Never use a password-only session as a substitute for the
            hardware-key gate.
          </li>
        </ul>
      </section>
    </div>
  );
}
