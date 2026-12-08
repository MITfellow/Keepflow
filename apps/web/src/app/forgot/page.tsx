"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { AppLogo } from "@/components/ui/AppLogo";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/FormFields";
import { api } from "@/lib/api/client";
import { useToast } from "@/components/ui/Feedback";

/**
 * Forgot password (brief §9.19): email → six-digit code step with
 * auto-advancing boxes and paste support.
 */
export default function ForgotPage() {
  const router = useRouter();
  const { toast } = useToast();
  const [email, setEmail] = React.useState("");
  const [step, setStep] = React.useState<"email" | "code">("email");
  const [code, setCode] = React.useState<string[]>(["", "", "", "", "", ""]);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const refs = React.useRef<Array<HTMLInputElement | null>>([]);

  const requestCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError("Enter a valid email address.");
      return;
    }
    setBusy(true);
    try {
      await api.recoveryRequest(email);
      setStep("code");
      setError(null);
      setTimeout(() => refs.current[0]?.focus(), 60);
    } catch {
      setError("Could not send the code. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  const verify = () => {
    const joined = code.join("");
    if (joined.length < 6) {
      setError("Enter the 6-digit code from your email.");
      return;
    }
    // Mock: any 6 digits verify. Real flow exchanges the code server-side.
    toast("Code accepted. Set a new password in Settings after signing in.");
    router.push("/sign-in");
  };

  const onDigit = (index: number, raw: string) => {
    const digits = raw.replace(/\D/g, "");
    if (!digits) {
      setCode((cur) => cur.map((d, i) => (i === index ? "" : d)));
      return;
    }
    // Paste support: fill from this box forward.
    const next = [...code];
    let pos = index;
    for (const ch of digits.slice(0, 6 - index)) {
      next[pos] = ch;
      pos += 1;
    }
    setCode(next);
    const focusIdx = Math.min(5, index + digits.length);
    refs.current[focusIdx]?.focus();
  };

  const onKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace" && !code[index] && index > 0) {
      refs.current[index - 1]?.focus();
    }
  };

  return (
    <div className="auth-col mx-auto flex w-full flex-col items-center px-4 pt-16 pb-16">
      <AppLogo size={56} />
      <h1 className="type-large-title mt-5">Reset password</h1>

      {step === "email" ? (
        <>
          <p className="type-subhead mt-1 text-center text-ink-2">
            We will email a six-digit code. It works whether or not the address has an account.
          </p>
          <form onSubmit={requestCode} className="mt-8 flex w-full flex-col gap-4" noValidate>
            <TextField
              label="Email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              error={error ?? undefined}
            />
            <Button type="submit" variant="primary" size="large" className="w-full" loading={busy}>
              Send code
            </Button>
          </form>
        </>
      ) : (
        <>
          <p className="type-subhead mt-1 text-center text-ink-2">
            Enter the code sent to <span className="font-medium text-ink">{email}</span>
          </p>
          <div className="mt-6 flex gap-2" role="group" aria-label="Six digit verification code">
            {code.map((d, i) => (
              <input
                key={i}
                ref={(el) => {
                  refs.current[i] = el;
                }}
                value={d}
                onChange={(e) => onDigit(i, e.target.value)}
                onKeyDown={(e) => onKeyDown(i, e)}
                inputMode="numeric"
                autoComplete={i === 0 ? "one-time-code" : "off"}
                aria-label={`Digit ${i + 1}`}
                className="type-title-2 h-14 w-12 rounded-md bg-surface-2 text-center tabular-nums focus:outline-none focus:ring-2 focus:ring-accent"
              />
            ))}
          </div>
          {error ? (
            <p role="alert" className="type-footnote mt-3 text-danger">{error}</p>
          ) : null}
          <Button variant="primary" size="large" className="mt-6 w-full" onClick={verify}>
            Verify code
          </Button>
          <button
            type="button"
            onClick={() => { setStep("email"); setCode(["", "", "", "", "", ""]); }}
            className="type-subhead mt-4 font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent"
          >
            Resend code
          </button>
        </>
      )}

      <p className="type-subhead mt-8 text-ink-2">
        <a href="/sign-in" className="font-medium text-accent-text focus-visible:outline-2 focus-visible:outline-accent">
          Back to sign in
        </a>
      </p>
    </div>
  );
}
