"use client";

import * as React from "react";
import { Plus, X } from "phosphor-react";
import { useMe } from "@/lib/api/hooks";
import { PageHeader } from "@/components/shell/AppShell";
import { Button } from "@/components/ui/Button";
import { Sheet } from "@/components/ui/Sheet";
import { TextField } from "@/components/ui/FormFields";
import { SegmentedControl } from "@/components/ui/Controls";
import { useToast } from "@/components/ui/Feedback";

interface Member {
  name: string;
  email: string;
  role: "Owner" | "Admin" | "Member";
  you?: boolean;
}

interface Invite {
  email: string;
  role: string;
  expires: string;
}

const SEED_MEMBERS: Member[] = [
  { name: "Asha Kapoor", email: "asha@example.com", role: "Owner", you: true },
  { name: "Ravi Menon", email: "ravi@example.com", role: "Admin" },
  { name: "Sara Thomas", email: "sara@example.com", role: "Member" },
];

/** Team members (brief §9.16): role chips, invite sheet, pending list. */
export default function TeamMembersPage() {
  const { toast } = useToast();
  const me = useMe();
  const [members] = React.useState<Member[]>(SEED_MEMBERS);
  const [invites, setInvites] = React.useState<Invite[]>([
    { email: "kabir@example.com", role: "Member", expires: "in 5 days" },
  ]);
  const [inviteOpen, setInviteOpen] = React.useState(false);
  const [revokeTarget, setRevokeTarget] = React.useState<string | null>(null);
  const [email, setEmail] = React.useState("");
  const [role, setRole] = React.useState<"Admin" | "Member">("Member");
  const [error, setError] = React.useState<string | null>(null);

  const sendInvite = () => {
    const trimmed = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setError("Enter a valid email address.");
      return;
    }
    setInvites((cur) => [...cur, { email: trimmed, role, expires: "in 7 days" }]);
    setEmail("");
    setError(null);
    setInviteOpen(false);
    toast(`Invitation sent to ${trimmed}.`);
  };

  return (
    <>
      <PageHeader title="Team members" />
      <p className="type-subhead max-w-xl text-ink-2">
        Workspaces are shared deliberately: members see only what their role allows, and every
        action lands in the audit log.
      </p>

      <section aria-label="Members" className="mt-6 max-w-xl">
        <ul className="divide-y divide-line rounded-xl border border-line">
          {members.map((m) => (
            <li key={m.email} className="flex items-center gap-3 px-4 py-3">
              <span
                aria-hidden
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-2 type-footnote font-semibold"
              >
                {m.name.split(" ").map((w) => w[0]).slice(0, 2).join("")}
              </span>
              <span className="min-w-0 flex-1">
                <span className="type-headline block truncate">
                  {m.name}
                  {m.you ? <span className="type-footnote ml-1.5 font-normal text-ink-2">(you)</span> : null}
                </span>
                <span className="type-footnote block truncate text-ink-2">{m.email}</span>
              </span>
              <span className="rounded-pill bg-surface-2 px-2 py-0.5 type-caption font-medium">{m.role}</span>
            </li>
          ))}
        </ul>
      </section>

      {invites.length > 0 ? (
        <section aria-label="Pending invitations" className="mt-8 max-w-xl">
          <h2 className="type-title-3">Pending invitations</h2>
          <ul className="mt-3 divide-y divide-line rounded-xl border border-line">
            {invites.map((inv) => (
              <li key={inv.email} className="flex items-center gap-3 px-4 py-3">
                <span className="min-w-0 flex-1">
                  <span className="type-subhead block truncate font-medium">{inv.email}</span>
                  <span className="type-footnote block text-ink-2">
                    {inv.role} · expires {inv.expires}
                  </span>
                </span>
                <button
                  type="button"
                  aria-label={`Revoke invitation for ${inv.email}`}
                  onClick={() => setRevokeTarget(inv.email)}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-ink-2 transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <X size={16} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <Button variant="primary" className="mt-6" onClick={() => setInviteOpen(true)}>
        <Plus size={16} aria-hidden /> Invite member
      </Button>

      <Sheet
        open={Boolean(revokeTarget)}
        onOpenChange={(o) => !o && setRevokeTarget(null)}
        title="Revoke this invitation?"
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="plain" onClick={() => setRevokeTarget(null)}>Keep invitation</Button>
            <Button
              variant="destructive-plain"
              onClick={() => {
                if (revokeTarget) {
                  setInvites((cur) => cur.filter((x) => x.email !== revokeTarget));
                  toast("Invitation revoked.");
                }
                setRevokeTarget(null);
              }}
            >
              Revoke invitation
            </Button>
          </div>
        }
      >
        <p className="type-body text-ink-2">
          The invitation for <span className="font-medium text-ink">{revokeTarget}</span> will
          be cancelled, and that person will not be able to join with it. You can invite them
          again any time.
        </p>
      </Sheet>

      <Sheet
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        title="Invite a member"
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={() => setInviteOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={sendInvite}>Send invitation</Button>
          </div>
        }
      >
        <div className="flex flex-col gap-4">
          <TextField
            label="Email"
            type="email"
            value={email}
            onChange={(e) => { setEmail(e.target.value); setError(null); }}
            placeholder="name@example.com"
            error={error ?? undefined}
            helperText="They join when they accept. Nothing is shared before that."
          />
          <div>
            <p className="type-subhead mb-2 font-medium">Role</p>
            <SegmentedControl
              label="Invite role"
              options={[
                { value: "Member", label: "Member" },
                { value: "Admin", label: "Admin" },
              ]}
              value={role}
              onChange={(v) => setRole(v as "Admin" | "Member")}
            />
            <p className="type-footnote mt-2 text-ink-2">
              {role === "Admin"
                ? "Admins can manage members, billing, and agent permissions."
                : "Members can run agents and approve within their limits."}
            </p>
          </div>
        </div>
      </Sheet>
      <span className="sr-only">{me.data?.email ?? ""}</span>
    </>
  );
}
