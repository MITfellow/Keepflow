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
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (name.trim().length < 2) {
      setError("Tell us your name so the workspace feels like yours.");
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError("Enter a valid email address.");
      return;
    }
    if (password.length < 12) {
      setError("Use at least 12 characters. Longer is stronger.");
      return;
    }
    setBusy(true);
    try {
      await api.signup({ email, password, name: name.trim() });
      toast("Account created. Welcome to AgentStore.");
      router.push("/");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create your account. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-col mx-auto flex w-full flex-col items-center px-4 pt-16 pb-16">
      <AppLogo size={56} />
      <h1 className="type-large-title mt-5">{ta("createTitle")}</h1>
      <p className="type-subhead mt-1 text-ink-2">{ta("createSub")}</p>

      <form onSubmit={submit} className="mt-8 flex w-full flex-col gap-4" noValidate>
        <TextField label={ta("name")} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" />
        <TextField label={ta("email")} type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
        <TextField
          label={ta("password")}
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          helperText="12 characters or more. You can add a passkey later in Settings."
          error={error ?? undefined}
        />
        <Button type="submit" variant="primary" size="large" className="w-full" loading={busy}>
          {ta("createAccount")}
        </Button>
      </form>

      <p className="type-subhead mt-6 text-ink-2">
        {ta("alreadyHave")}{" "}
        <a href="/sign-in" className="font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
          {ta("signIn")}
        </a>
      </p>
    </div>
  );
}
