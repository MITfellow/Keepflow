import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Workspaces & members",
  description:
    "Workspaces are AgentStore's tenancy boundary: roles, members, and invites.",
};

export default function WorkspacesPage() {
  return (
    <>
      <h1>Workspaces &amp; members</h1>
      <p>
        Everything belongs to a workspace — installs, runs, billing,
        audit. Roles: <code>owner</code>, <code>admin</code>,{" "}
        <code>member</code>. Non-members get <code>404</code> for
        workspace resources (existence is never leaked). All routes need
        a session.
      </p>

      <h2>Create and list</h2>
      <pre>
        <code>{`POST /v1/workspaces            { "name": "Acme Ops" }
201 { id, name, countryRegion: "IN",
      defaultApprovalMode: "ask_risky", killSwitchEnabled: false }

GET  /v1/workspaces            ->  { items: [{ id, name, role, countryRegion }] }
GET  /v1/workspaces/{id}       ->  workspace + yourRole`}</code>
      </pre>
      <p>
        Signup already creates a personal workspace; additional
        workspaces are for teams. Creating one is audited (
        <code>workspace.created</code>).
      </p>

      <h2>Members (owner/admin only)</h2>
      <pre>
        <code>{`GET  /v1/workspaces/{id}/members
POST /v1/workspaces/{id}/members   { "userId": "…", "role": "admin" | "member" }

201 { userId, role }   ·   409 if already a member   ·   audited as member.added`}</code>
      </pre>
      <p>
        The target must be an existing user (sign-up first). Member
        lists include email, name, role, and joined-at.
      </p>

      <h2>Invites (owner/admin only)</h2>
      <pre>
        <code>{`POST   /v1/workspaces/{id}/invites            { "email": "…", "role": "member" }
201 { inviteId, expiresAt, emailSent: false }

GET    /v1/workspaces/{id}/invites            pending invites only
DELETE /v1/workspaces/{id}/invites/{inviteId} -> 204`}</code>
      </pre>
      <ul>
        <li>Invite tokens are hashed at rest, expire in 7 days, single-purpose, revocable.</li>
        <li>
          <code>emailSent: false</code> is honest: SMTP isn&apos;t
          configured yet, so no email is claimed sent. Delivery lands
          with the mail milestone.
        </li>
      </ul>

      <div className="status-note">
        <strong>Tenant isolation is tested, not promised:</strong> the
        live-DB suite signs up two users and asserts the second gets{" "}
        <code>404</code> for the first user&apos;s workspace.
      </div>
    </>
  );
}
