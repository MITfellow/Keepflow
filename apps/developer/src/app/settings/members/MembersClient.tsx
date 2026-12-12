"use client";

/**
 * Settings → Members (D1 UI, wired-lite).
 *
 * Org context: the organization id stored by /join on creation
 * (localStorage `dev-org-id`). No org id → honest empty state linking /join.
 * With an org id: GET members + invitations, POST invitations, and revoke
 * via POST /dev/v1/organizations/{orgId}/invitations/{id}/revoke
 * (reconciled with apps/api/src/routes/devOrgs.ts). 404/501/network renders
 * an unavailable banner, never fake data.
 *
 * Role values follow the landed backend OrgRoleSchema minus `owner`
 * (owners are not invited): admin, developer, analyst, support, billing,
 * readonly. NOTE: docs/portal/openapi-dev-v1.yaml still lists
 * [admin,billing,publisher,viewer] for invitations — coordinator to
 * reconcile the YAML against the landed backend enum.
 */

import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Select, TextField } from "@agentstore/ui";
import {
  DevApiError,
  devApiRequest,
  fieldMessage,
  isUnavailableError,
  problemMessage,
  readStoredOrgId,
  type InvitationItem,
  type MemberItem,
  type PagedItems,
} from "@/lib/devApi";

const ROLE_OPTIONS = [
  { value: "admin", label: "Admin — can manage members and settings" },
  {
    value: "developer",
    label: "Developer — can manage agents and releases",
  },
  { value: "analyst", label: "Analyst — can read analytics" },
  { value: "support", label: "Support — can answer buyer messages" },
  { value: "billing", label: "Billing — can view finance" },
  { value: "readonly", label: "Read-only — can view, cannot change" },
] as const;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Plain-language role names matching the invite form's role options. */
function roleLabel(role?: string): string {
  switch (role?.trim().toLowerCase()) {
    case "admin":
      return "Admin";
    case "developer":
      return "Developer";
    case "analyst":
      return "Analyst";
    case "support":
      return "Support";
    case "billing":
      return "Billing";
    case "readonly":
      return "Read-only";
    default:
      return role ? role : "not listed";
  }
}

function isPending(invite: InvitationItem): boolean {
  if (invite.acceptedAt) return false;
  if (invite.expiresAt && new Date(invite.expiresAt).getTime() < Date.now()) {
    return false;
  }
  return true;
}

export function MembersClient() {
  const [orgId, setOrgId] = useState<string | null>(null);
  const [orgChecked, setOrgChecked] = useState(false);
  const [members, setMembers] = useState<MemberItem[] | null>(null);
  const [invitations, setInvitations] = useState<InvitationItem[] | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<string>("developer");
  const [inviteErrors, setInviteErrors] = useState<
    Partial<Record<"email" | "role", string>>
  >({});
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokeConfirmId, setRevokeConfirmId] = useState<string | null>(null);

  const load = useCallback(async (id: string) => {
    setLoading(true);
    setUnavailable(null);
    setLoadError(null);
    try {
      const [membersPage, invitationsPage] = await Promise.all([
        devApiRequest<PagedItems<MemberItem>>(
          `/dev/v1/organizations/${id}/members`,
        ),
        devApiRequest<PagedItems<InvitationItem>>(
          `/dev/v1/organizations/${id}/invitations`,
        ),
      ]);
      setMembers(Array.isArray(membersPage.items) ? membersPage.items : []);
      setInvitations(
        Array.isArray(invitationsPage.items) ? invitationsPage.items : [],
      );
    } catch (error) {
      setMembers([]);
      setInvitations([]);
      if (isUnavailableError(error)) {
        setUnavailable(
          `${problemMessage(error)} Members and invitations could not be loaded. Nothing was changed.`,
        );
      } else {
        setLoadError(problemMessage(error));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const stored = readStoredOrgId();
    setOrgId(stored);
    setOrgChecked(true);
    if (stored) {
      void load(stored);
    }
  }, [load]);

  async function submitInvite(event: React.FormEvent) {
    event.preventDefault();
    if (!orgId) return;
    const errors: typeof inviteErrors = {};
    if (!EMAIL_RE.test(inviteEmail.trim())) {
      errors.email = "Enter a valid email address.";
    }
    if (!inviteRole) {
      errors.role = "Choose a role.";
    }
    setInviteErrors(errors);
    setInviteNotice(null);
    if (Object.keys(errors).length > 0) return;

    setInviteBusy(true);
    try {
      // Landed POST response: {InvitationCreateSchema} with `invitationId`
      // (no `id`) plus token/emailSent. Normalize to the list shape.
      const createdRaw = await devApiRequest<{
        id?: string;
        invitationId?: string;
        email?: string;
        role?: string;
        expiresAt?: string;
        acceptedAt?: string | null;
      }>(`/dev/v1/organizations/${orgId}/invitations`, {
        method: "POST",
        body: { email: inviteEmail.trim(), role: inviteRole },
      });
      const created: InvitationItem = {
        id: createdRaw.id ?? createdRaw.invitationId ?? "",
        email: createdRaw.email ?? inviteEmail.trim(),
        role: createdRaw.role ?? inviteRole,
        expiresAt: createdRaw.expiresAt,
        acceptedAt: createdRaw.acceptedAt ?? null,
      };
      setInvitations((prev) => [created, ...(prev ?? [])]);
      setInviteNotice(
        `Invitation created for ${inviteEmail.trim()}. They will receive it by email.`,
      );
      setInviteEmail("");
    } catch (error) {
      if (isUnavailableError(error)) {
        setUnavailable(
          `${problemMessage(error)} The invitation was not sent.`,
        );
      } else if (error instanceof DevApiError) {
        const mapped: typeof inviteErrors = {};
        const emailMsg = fieldMessage(error.fields, ["email"]);
        const roleMsg = fieldMessage(error.fields, ["role"]);
        if (emailMsg) mapped.email = emailMsg;
        if (roleMsg) mapped.role = roleMsg;
        if (Object.keys(mapped).length > 0) {
          setInviteErrors(mapped);
        } else if (error.status === 409) {
          setInviteErrors({
            email:
              "There is already a pending invitation for this email. Revoke it before inviting again.",
          });
        } else {
          setInviteErrors({ email: problemMessage(error) });
        }
      } else {
        setInviteErrors({ email: problemMessage(error) });
      }
    } finally {
      setInviteBusy(false);
    }
  }

  async function revokeInvitation(invite: InvitationItem) {
    if (!orgId) return;
    setRevokingId(invite.id);
    setUnavailable(null);
    try {
      await devApiRequest<unknown>(
        `/dev/v1/organizations/${orgId}/invitations/${invite.id}/revoke`,
        { method: "POST" },
      );
      setInvitations((prev) =>
        (prev ?? []).filter((entry) => entry.id !== invite.id),
      );
      setRevokeConfirmId(null);
      setInviteNotice("Invitation revoked.");
    } catch (error) {
      if (isUnavailableError(error)) {
        setUnavailable(
          `${problemMessage(error)} The invitation was not revoked.`,
        );
      } else {
        setInviteNotice(`The invitation could not be revoked: ${problemMessage(error)}`);
      }
    } finally {
      setRevokingId(null);
    }
  }

  if (!orgChecked) {
    return (
      <>
        <h1>Members</h1>
        <p role="status">Loading members…</p>
      </>
    );
  }

  if (!orgId) {
    return (
      <section className="empty-state" aria-labelledby="members-title">
        <h1 id="members-title">Members</h1>
        <p className="empty-state-text">
          Create or join an organization first. Members belong to an
          organization, and you do not have one in this browser yet.
        </p>
        <p>
          <a className="button button-primary" href="/join">
            Create or join an organization
          </a>
        </p>
      </section>
    );
  }

  const pending = (invitations ?? []).filter(isPending);

  return (
    <>
      <h1>Members</h1>

      <nav aria-label="Organization settings">
        <ul className="settings-subnav">
          <li>
            <a href="/settings">General</a>
          </li>
          <li>
            <a href="/settings/members" aria-current="page">
              Members
            </a>
          </li>
        </ul>
      </nav>

      {unavailable ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">
            Organization service not connected yet
          </p>
          <p>{unavailable}</p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => void load(orgId)}
          >
            Try again
          </Button>
        </div>
      ) : null}
      {loadError ? (
        <div className="banner banner-danger" role="alert">
          <p className="banner-title">Members could not be loaded</p>
          <p>{loadError}</p>
          <Button
            type="button"
            variant="secondary"
            size="large"
            onClick={() => void load(orgId)}
          >
            Try again
          </Button>
        </div>
      ) : null}
      {inviteNotice ? (
        <p className="notice notice-success" role="status">
          {inviteNotice}
        </p>
      ) : null}
      {loading ? (
        <p role="status">Loading members…</p>
      ) : null}

      <section className="panel" aria-labelledby="invite-title">
        <h2 id="invite-title">Invite a member</h2>
        <p>
          The invitation is single-use, expires in 7 days, and is tied to
          this email and role.
        </p>
        <form className="form-stack" onSubmit={submitInvite} noValidate>
          <TextField
            id="invite-email"
            label="Email"
            type="email"
            required
            autoComplete="off"
            value={inviteEmail}
            error={inviteErrors.email}
            onChange={(e) => setInviteEmail(e.target.value)}
          />
          <Select
            id="invite-role"
            label="Role"
            required
            value={inviteRole}
            error={inviteErrors.role}
            onChange={(e) => setInviteRole(e.target.value)}
          >
            {ROLE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
          <div className="join-actions">
            <Button type="submit" size="large" loading={inviteBusy}>
              Send invitation
            </Button>
          </div>
        </form>
      </section>

      <section className="panel" aria-labelledby="members-list-title">
        <h2 id="members-list-title">Current members</h2>
        {members === null || loading ? (
          <p>Loading members…</p>
        ) : members.length === 0 ? (
          <p>No members were returned by the service yet.</p>
        ) : (
          <ul className="members-list">
            {members.map((member) => (
              <li key={member.id}>
                <span>
                  <strong>{member.name ?? member.email ?? member.userId ?? member.id}</strong>
                  <span className="step-text">
                    {member.email && member.name ? `${member.email} · ` : ""}
                    {member.role ? `Role: ${roleLabel(member.role)}` : "Role not listed"}
                    {member.joinedAt ? ` · Joined ${member.joinedAt}` : ""}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="panel" aria-labelledby="pending-title">
        <h2 id="pending-title">Pending invitations</h2>
        {invitations === null || loading ? (
          <p>Loading invitations…</p>
        ) : pending.length === 0 ? (
          <p>No pending invitations.</p>
        ) : (
          <ul className="members-list">
            {pending.map((invite) => {
              const confirming = revokeConfirmId === invite.id;
              return (
                <li key={invite.id}>
                  <span className="members-list-main">
                    <strong>{invite.email ?? invite.id}</strong>{" "}
                    <Badge tone="warning">Pending</Badge>
                    <span className="step-text">
                      Role: {roleLabel(invite.role)}
                      {invite.expiresAt ? ` · Expires ${invite.expiresAt}` : ""}
                    </span>
                  </span>
                  {confirming ? (
                    <div
                      className="release-inline-confirm members-revoke-confirm"
                      role="alert"
                    >
                      <p className="banner-title">Revoke this invitation?</p>
                      <p>
                        Revoke the invitation for{" "}
                        {invite.email ?? invite.id}? They will no longer be
                        able to join with this invitation. This cannot be
                        undone.
                      </p>
                      <div className="release-actions-row">
                        <Button
                          type="button"
                          variant="danger"
                          size="large"
                          loading={revokingId === invite.id}
                          onClick={() => void revokeInvitation(invite)}
                        >
                          Confirm revoke
                        </Button>
                        <Button
                          type="button"
                          variant="secondary"
                          size="large"
                          disabled={revokingId === invite.id}
                          onClick={() => setRevokeConfirmId(null)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant="secondary"
                      size="large"
                      loading={revokingId === invite.id}
                      aria-label={`Revoke invitation for ${invite.email ?? invite.id}`}
                      onClick={() => setRevokeConfirmId(invite.id)}
                    >
                      Revoke
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <p>
        <a href="/settings">Back to organization settings</a>
      </p>
    </>
  );
}
