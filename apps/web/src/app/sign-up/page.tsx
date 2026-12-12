"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { AppLogo } from "@/components/ui/AppLogo";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/FormFields";
import { api, ApiError } from "@/lib/api/client";
import { useToast } from "@/components/ui/Feedback";

/** Sign-up (brief §9.19): creates the account + personal workspace. */
export default function SignUpPage() {
  const router = useRouter();
  const ta = useTranslations("authPage");
  const { toast } = useToast();
  const [name, setName] = React.useState("");
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [nameError, setNameError] = React.useState<string | null>(null);
  const [emailError, setEmailError] = React.useState<string | null>(null);
  const [passwordError, setPasswordError] = React.useState<string | null>(null);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [capsLock, setCapsLock] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const nameRef = React.useRef<HTMLInputElement>(null);
  const emailRef = React.useRef<HTMLInputElement>(null);
  const passwordRef = React.useRef<HTMLInputElement>(null);

  const clearErrors = () => {
    setNameError(null);
    setEmailError(null);
    setPasswordError(null);
    setFormError(null);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    clearErrors();
    if (name.trim().length < 2) {
      setNameError("Tell us your name so the workspace feels like yours.");
      nameRef.current?.focus();
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setEmailError("Enter a valid email address.");
      emailRef.current?.focus();
      return;
    }
    if (password.length < 12) {
      setPasswordError("Use at least 12 characters. Longer is stronger.");
      passwordRef.current?.focus();
      return;
    }
    setBusy(true);
    try {
      await api.signup({ email, password, name: name.trim() });
      toast("Account created. Welcome to AgentStore.");
      router.push("/");
    } catch (err) {
      setFormError(err instanceof ApiError ? err.message : "Could not create your account. Check the details above, then try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-col mx-auto flex w-full flex-col items-center px-4 pt-16 pb-16">
      <AppLogo size={56} />
      <h1 className="type-large-title mt-5 text-center">{ta("createTitle")}</h1>
      <p className="type-subhead mt-1 text-center text-ink-2">{ta("createSub")}</p>
      <p className="type-subhead mt-2 text-center text-ink-2">
        One account covers your agents, runs, and approvals.
      </p>

      <form onSubmit={submit} className="mt-8 flex w-full flex-col gap-4" noValidate>
        <TextField ref={nameRef} label={ta("name")} autoComplete="name" autoFocus value={name} onChange={(e) => { setName(e.target.value); setNameError(null); setFormError(null); }} placeholder="Your name" error={nameError ?? undefined} />
        <TextField ref={emailRef} label={ta("email")} type="email" autoComplete="email" value={email} onChange={(e) => { setEmail(e.target.value); setEmailError(null); setFormError(null); }} placeholder="you@example.com" error={emailError ?? undefined} />
        <TextField
          ref={passwordRef}
          label={ta("password")}
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => { setPassword(e.target.value); setPasswordError(null); setFormError(null); }}
          onKeyDown={(e) => setCapsLock(e.getModifierState?.("CapsLock") ?? false)}
          onKeyUp={(e) => setCapsLock(e.getModifierState?.("CapsLock") ?? false)}
          helperText={capsLock ? "Caps Lock is on — your password may be typed in capitals." : "12 characters or more. You can add a passkey later in Settings."}
          error={passwordError ?? undefined}
        />
        {formError ? (
          <p role="alert" className="type-footnote rounded-md bg-surface-2 px-3 py-2 text-danger">
            {formError}
          </p>
        ) : null}
        <Button type="submit" variant="primary" size="large" className="w-full" loading={busy}>
          {ta("createAccount")}
        </Button>
      </form>

      <p className="type-subhead mt-6 inline-flex min-h-11 items-center text-ink-2">
        {ta("alreadyHave")}{" "}
        <a href="/sign-in" className="ml-1 inline-flex min-h-11 items-center font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
          {ta("signIn")}
        </a>
      </p>
    </div>
  );
}
