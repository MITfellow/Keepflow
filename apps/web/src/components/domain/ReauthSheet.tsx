"use client";

import * as React from "react";
import { Fingerprint, Warning } from "phosphor-react";
import { Sheet } from "@/components/ui/Sheet";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/FormFields";
import { api } from "@/lib/api/client";
import { useToast } from "@/components/ui/Feedback";

/**
 * Session-expired re-authentication (brief §9.20): preserves the
 * person's place — on success they return to what they were doing.
 */
export function ReauthSheet({
  open,
  onClose,
  onSuccess,
}: {
  open: boolean;
  onClose: () => void;
  onSuccess?: () => void;
}) {
  const { toast } = useToast();
  const [password, setPassword] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [capsLock, setCapsLock] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.login({ email: "asha@example.com", password });
      setPassword("");
      setError(null);
      onClose();
      onSuccess?.();
      toast("Welcome back. Nothing was lost.");
    } catch {
      setError("That password did not match. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Session expired"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="plain" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={(e) => void submit(e)}>
            <Fingerprint size={16} aria-hidden /> Re-authenticate
          </Button>
        </div>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <p className="type-body text-ink-2">
          For your security, sensitive actions need a fresh sign-in. Your place is kept exactly as you left it.
        </p>
        <TextField
          label="Password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => { setPassword(e.target.value); setError(null); }}
          onKeyDown={(e) => setCapsLock(e.getModifierState?.("CapsLock") ?? false)}
          onKeyUp={(e) => setCapsLock(e.getModifierState?.("CapsLock") ?? false)}
          helperText={capsLock ? "Caps Lock is on — your password may be typed in capitals." : undefined}
          error={error ?? undefined}
        />
        <p className="type-footnote flex items-start gap-2 text-ink-2">
          <Warning size={14} aria-hidden className="mt-0.5 shrink-0 text-warning" />
          In this demo, any password except “wrong-password” works.
        </p>
      </form>
    </Sheet>
  );
}
