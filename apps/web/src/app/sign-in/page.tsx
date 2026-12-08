"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Fingerprint } from "phosphor-react";
import { AppLogo } from "@/components/ui/AppLogo";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/FormFields";
import { api, ApiError } from "@/lib/api/client";
import { useToast } from "@/components/ui/Feedback";

/**
 * Sign-in (brief §9.19): centered 400px column, wordmark, passkey
 * primary when supported, email + password, inline specific errors.
 * Only configured factors are offered; no third-party logos.
 */
export default function SignInPage() {
  const router = useRouter();
  const ta = useTranslations("authPage");
  const { toast } = useToast();
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [passkeyBusy, setPasskeyBusy] = React.useState(false);
  const passkeySupported =
    typeof window !== "undefined" && "PublicKeyCredential" in window;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError("Enter a valid email address.");
      return;
    }
    if (password.length < 8) {
      setError("Password must be at least 8 characters.");
      return;
    }
    setBusy(true);
    try {
      await api.login({ email, password });
      toast("Welcome back.");
      router.push("/");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not sign in. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  const passkey = async () => {
    setPasskeyBusy(true);
    try {
      // Mock mode: the platform authenticator exchange is simulated by
      // the API layer. Real WebAuthn ceremonies land with the backend.
      await api.login({ email: email || "asha@example.com", password: "passkey" });
      toast("Welcome back.");
      router.push("/");
    } catch {
      setError("Passkey sign-in did not complete. Use your password instead.");
    } finally {
      setPasskeyBusy(false);
    }
  };

  return (
    <div className="auth-col mx-auto flex w-full flex-col items-center px-4 pt-16 pb-16">
      <AppLogo size={56} />
      <h1 className="type-large-title mt-5">{ta("signIn")}</h1>
      <p className="type-subhead mt-1 text-ink-2">{ta("signInSub")}</p>

      <form onSubmit={submit} className="mt-8 flex w-full flex-col gap-4" noValidate>
        {passkeySupported ? (
          <Button
            type="button"
            variant="primary"
            size="large"
            className="w-full"
            loading={passkeyBusy}
            onClick={() => void passkey()}
          >
            <Fingerprint size={18} aria-hidden /> {ta("continueWithPasskey")}
          </Button>
        ) : null}

        <TextField
          label={ta("email")}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@example.com"
        />
        <TextField
          label={ta("password")}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={error ?? undefined}
        />

        <Button type="submit" variant={passkeySupported ? "tonal" : "primary"} size="large" className="w-full" loading={busy}>
          {ta("continue")}
        </Button>
      </form>

      <div className="type-subhead mt-6 flex flex-col items-center gap-2 text-ink-2">
        <a href="/forgot" className="font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
          {ta("forgotPassword")}
        </a>
        <span>
          {ta("newHere")}{" "}
          <a href="/sign-up" className="font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
            {ta("createAccount")}
          </a>
        </span>
      </div>
    </div>
  );
}
