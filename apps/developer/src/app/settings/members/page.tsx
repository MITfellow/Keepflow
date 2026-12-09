import { MembersClient } from "./MembersClient";

/**
 * /settings/members (D1 UI): members + pending invitations, wired-lite to
 * /dev/v1. Without an organization context it shows the honest empty state.
 */
export default function SettingsMembersPage() {
  return <MembersClient />;
}
