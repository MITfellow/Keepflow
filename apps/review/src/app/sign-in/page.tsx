"use client";

/**
 * Reviewer session state (D6). Probes GET /dev/v1/review/queue to derive
 * enrollment/SSO status from the service's own refusals — this page never
 * claims a tier or enrollment the server did not confirm. Hardware-key
 * registration happens here for an enrolled SSO session.
 *
 * Auth coherence: registration opens a plain-language explainer panel
 * first (same numbered-step style as the Developer Portal /join TOTP
 * step). The browser authenticator prompt runs only from that panel's
 * "Continue — use hardware key" button; cancelling the prompt returns
 * to the panel with a retry message, distinct from server refusals.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  HardwareKeyError,
  getQueue,
  hardwareKeyPromptMessage,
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
  const [registerPanelOpen, setRegisterPanelOpen] = useState(false);
  const panelHeadingRef = useRef<HTMLHeadingElement>(null);
  const registerButtonRef = useRef<HTMLButtonElement>(null);
  const returnFocusToRegisterRef = useRef(false);

  // Focus management for the explainer panel: move focus to its heading
  // when it opens; restore focus to the opener when it is cancelled.
  useEffect(() => {
    if (registerPanelOpen) {
      panelHeadingRef.current?.focus();
    } else if (returnFocusToRegisterRef.current) {
      returnFocusToRegisterRef.current = false;
      registerButtonRef.current?.focus();
    }
  }, [registerPanelOpen]);

  const check = useCallback(async () => {
    setState("checking");
    setMessage(null);
    try {
      await getQueue();
      setRegisterPanelOpen(false);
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

  function openRegisterPanel() {
    setRegisterMessage(null);
    setRegisterPanelOpen(true);
  }

  function cancelRegisterPanel() {
    returnFocusToRegisterRef.current = true;
    setRegisterPanelOpen(false);
    setRegisterMessage(null);
  }

  async function handleRegister() {
    setRegisterBusy(true);
    setRegisterMessage(null);
    try {
      await registerHardwareKey();
      setRegisterPanelOpen(false);
      setRegisterMessage("Hardware key registered. Checking session…");
      await check();
    } catch (caught) {
      // A cancelled/timed-out browser prompt returns to the explainer
      // panel with a retry message; server refusals (for example
      // hardware_key_invalid) keep their verbatim problem message.
      const promptMessage = hardwareKeyPromptMessage(caught);
      setRegisterPanelOpen(true);
      setRegisterMessage(
        promptMessage ??
          (caught instanceof HardwareKeyError
            ? caught.message
            : problemMessage(caught)),
      );
      requestAnimationFrame(() => panelHeadingRef.current?.focus());
    } finally {
      setRegisterBusy(false);
    }
  }

  const registerAlert = registerMessage ? (
    <div className="alert auth-alert" role="alert">
      <p>{registerMessage}</p>
    </div>
  ) : null;

  const registerControls = registerPanelOpen ? (
    <div className="auth-panel">
      <h3
        id="hardware-key-panel-heading"
        ref={panelHeadingRef}
        tabIndex={-1}
      >
        Use your hardware key
      </h3>
      <p>
        Nothing happens until you tap <strong>Continue — use hardware
        key</strong> below. Your browser will then ask for your security
        key. Tap yours or choose Windows Hello / Touch ID — AgentStore
        never sees your key; only its public credential is registered.
      </p>
      <ol className="auth-steps">
        <li>Tap your security key, or choose Windows Hello / Touch ID</li>
        <li>Follow your browser&apos;s prompt to finish</li>
        <li>Come back here — we will check your session</li>
      </ol>
      <p className="hint">
        Why a hardware key: the service checks this proof server-side on
        every review mutation, so a stolen password alone is never enough.
        You can cancel at any point — cancelling enrolls nothing, and you
        can try again.
      </p>
      {registerAlert}
      <div className="actions-row">
        <button
          type="button"
          className="btn btn-primary"
          disabled={registerBusy}
          onClick={() => void handleRegister()}
        >
          {registerBusy
            ? "Waiting for hardware key…"
            : "Continue — use hardware key"}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={registerBusy}
          onClick={cancelRegisterPanel}
        >
          Cancel
        </button>
      </div>
    </div>
  ) : (
    <p>
      <button
        type="button"
        ref={registerButtonRef}
        className="btn btn-primary"
        disabled={registerBusy}
        onClick={openRegisterPanel}
      >
        {state === "hardware_invalid"
          ? "Re-register hardware key"
          : "Register hardware key"}
      </button>
    </p>
  );

  return (
    <div className="page" aria-busy={state === "checking"}>
      <h1>Sign in</h1>
      <p role="status" aria-live="polite">
        {state === "checking" ? "Checking reviewer session…" : ""}
      </p>
      <p className="auth-account-note">
        <strong>One account across AgentStore.</strong> The storefront and
        Developer Portal (<code>/join</code>) use the same sign-in; Review
        adds reviewer enrollment and a hardware key after you sign in.
      </p>

      <section className="panel" aria-labelledby="session-heading">
        <h2 id="session-heading">Reviewer session</h2>
        <p>
          {state === "checking" ? (
            <span className="badge">Status: checking your session</span>
          ) : state === "enrolled" ? (
            <span className="badge">Status: enrolled — can read the queue</span>
          ) : state === "not_enrolled" ? (
            <span className="badge badge-warn">
              Status: signed in — action needed, hardware key not enrolled
            </span>
          ) : state === "sso_required" ? (
            <span className="badge badge-warn">
              Status: not a reviewer SSO session
            </span>
          ) : state === "hardware_invalid" ? (
            <span className="badge badge-danger">
              Status: hardware key rejected — action needed
            </span>
          ) : state === "unavailable" ? (
            <span className="badge badge-warn">Status: unknown — not checked</span>
          ) : (
            <span className="badge badge-danger">
              Status: session check failed
            </span>
          )}
        </p>
        {state === "enrolled" ? (
          <>
            <p>
              This session can read the review queue. Hardware-key step-up is
              still prompted before every decision, strike, appeal ruling,
              and rollout change, and senior-tier actions are checked
              server-side per case (for example, widening submissions).
            </p>
            <p>
              <Link className="btn btn-primary" href="/">
                Go to the review queue
              </Link>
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
            {registerControls}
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
            {registerControls}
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
        {!registerPanelOpen ? registerAlert : null}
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

      <section className="operator-section" aria-labelledby="operator-heading">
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
